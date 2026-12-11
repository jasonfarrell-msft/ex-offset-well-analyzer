import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createApp } from './app.mjs';
import { readConfig } from './config.mjs';
import { AppError } from './errors.mjs';

const config = readConfig({ ANALYSIS_ENABLED: 'true' });
const headers = { Origin: config.publicOrigin, 'X-Drill-Upload': '1', 'Content-Type': 'application/pdf' };
const body = Buffer.from('%PDF-test');
const pttepClassification = {
  documentType: 'PTTEP', route: 'extract_pttep',
  classifierAnalyzerId: config.classifierAnalyzerId,
  classifierApiVersion: config.classifierApiVersion,
  classifierProjectName: config.classifierProjectName,
  structureVerified: true, reasonCode: 'pttep_verified',
};
const kocClassification = {
  documentType: 'KOC', route: 'extract_koc',
  classifierAnalyzerId: config.classifierAnalyzerId,
  classifierApiVersion: config.classifierApiVersion,
  classifierProjectName: config.classifierProjectName,
  structureVerified: true, reasonCode: 'koc_verified',
};
const otherClassification = {
  documentType: 'other', route: 'declined',
  classifierAnalyzerId: config.classifierAnalyzerId,
  classifierApiVersion: config.classifierApiVersion,
  classifierProjectName: config.classifierProjectName,
  structureVerified: true, reasonCode: 'other_unrecognized',
};
async function serve(t, options = {}) {
  const server = createApp({
    config, analyzer: { analyze: async () => ({ extracted: { tables: [] }, rawResult: { contents: [] } }) },
    classifier: { classify: async () => ({ ...pttepClassification }) },
    readiness: { ready: true }, validate: async () => 1, ...options,
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return `http://127.0.0.1:${server.address().port}`;
}

test('rejects origin, compressed uploads, bytes, and parser failure before billing', async t => {
  let analyses = 0;
  const base = await serve(t, { analyzer: { analyze: async () => { analyses += 1; } }, validate: async () => {
    throw new AppError(400, 'invalid_pdf', 'Invalid PDF.');
  } });
  const health = await fetch(`${base}/api/health`);
  assert.ok(!health.headers.get('content-security-policy').includes('upgrade-insecure-requests'));
  assert.equal((await fetch(`${base}/api/analyses`, { method: 'POST', headers: { ...headers, Origin: 'https://other.invalid' }, body })).status, 403);
  assert.equal((await fetch(`${base}/api/analyses`, { method: 'POST', headers: { ...headers, 'Content-Encoding': 'gzip' }, body })).status, 415);
  assert.equal((await fetch(`${base}/api/analyses`, { method: 'POST', headers, body: Buffer.alloc(config.maxBytes + 1) })).status, 413);
  assert.equal((await fetch(`${base}/api/analyses`, { method: 'POST', headers, body })).status, 400);
  assert.equal(analyses, 0);
});

test('admits concurrent batch uploads within the configured capacity and returns opaque expiring no-store results', async t => {
  const completions = [];
  let clock = 0;
  const result = { tables: [{ name: 'Document 1', rows: [{ path: 'Well', value: 'Synthetic', confidence: 0.9 }] }] };
  const base = await serve(t, {
    now: () => clock,
    analyzer: { analyze: () => new Promise(resolve => { completions.push(resolve); }) },
  });

  const created = await fetch(`${base}/api/analyses`, { method: 'POST', headers, body });
  assert.equal(created.status, 202);
  const job = await created.json();
  assert.match(job.id, /^[\w-]{43}$/);
  const second = await fetch(`${base}/api/analyses`, { method: 'POST', headers, body });
  assert.equal(second.status, 202);
  const secondJob = await second.json();
  const third = await fetch(`${base}/api/analyses`, { method: 'POST', headers, body });
  assert.equal(third.status, 202);
  const thirdJob = await third.json();
  assert.equal((await fetch(`${base}/api/analyses`, { method: 'POST', headers, body })).status, 429);
  completions.forEach(complete => complete({ extracted: result, rawResult: { contents: [] } }));
  const read = await fetch(`${base}/api/analyses/${job.id}`);
  assert.equal(read.headers.get('cache-control'), 'no-store');
  assert.deepEqual((await read.json()).result, result);
  assert.equal((await fetch(`${base}/api/analyses/not-a-job`)).status, 404);
  assert.equal((await fetch(`${base}/api/save`, { method: 'POST' })).status, 404);
  clock = config.retentionMs + 1;
  assert.equal((await fetch(`${base}/api/analyses/${job.id}`)).status, 404);
});

test('validator service failures release admission and never call the analyzer', async t => {
  let analyses = 0;
  const codes = ['pdf_validator_unavailable', 'pdf_validation_timeout'];
  let validations = 0;
  const base = await serve(t, {
    analyzer: { analyze: async () => { analyses += 1; } },
    validate: async () => { throw new AppError(503, codes[validations++], 'Please try again later.'); },
  });
  for (const code of codes) {
    const response = await fetch(`${base}/api/analyses`, { method: 'POST', headers, body });
    assert.equal(response.status, 503);
    assert.deepEqual((await response.json()).error, { code, message: 'Please try again later.' });
  }
  assert.equal(validations, 2);
  assert.equal(analyses, 0);
});

test('uncertain analysis pauses further uploads and does not expose upstream data', async t => {
  const base = await serve(t, { analyzer: { analyze: async () => {
    throw new AppError(504, 'analysis_timeout', 'Status uncertain; uploads paused.', { uncertain: true });
  } } });
  const response = await fetch(`${base}/api/analyses`, { method: 'POST', headers, body });
  const job = await response.json();
  const state = await fetch(`${base}/api/analyses/${job.id}`).then(response => response.json());
  assert.equal(state.status, 'failed');
  assert.deepEqual(state.error, { code: 'analysis_timeout', message: 'Status uncertain; uploads paused.' });
  assert.equal((await fetch(`${base}/api/config`).then(response => response.json())).enabled, false);
  assert.equal((await fetch(`${base}/api/analyses`, { method: 'POST', headers, body })).status, 503);
});

test('keeps admission closed during read-only recovery, then returns late results and reopens without another analysis', async t => {
  let resolve;
  let analyses = 0;
  const recovery = new Promise(done => { resolve = done; });
  const operation = `${config.endpoint}/contentunderstanding/analyzerResults/private-operation?api-version=${config.apiVersion}`;
  const base = await serve(t, { analyzer: {
    analyze: async () => {
      analyses += 1;
      const error = new AppError(504, 'analysis_timeout', 'Checking the existing operation.', { uncertain: true });
      error.operation = operation;
      throw error;
    },
    reconcile: address => { assert.equal(address, operation); return recovery; },
  } });
  const created = await fetch(`${base}/api/analyses`, { method: 'POST', headers, body }).then(response => response.json());
  const state = await fetch(`${base}/api/analyses/${created.id}`).then(response => response.json());
  assert.equal(state.status, 'recovering');
  assert.equal(state.classification?.documentType, 'PTTEP');
  assert.equal(JSON.stringify(state).includes(operation), false);
  assert.equal((await fetch(`${base}/api/config`).then(response => response.json())).uploads, 'recovering');
  assert.equal((await fetch(`${base}/api/analyses`, { method: 'POST', headers, body })).status, 503);
  assert.equal(analyses, 1);
  resolve({ extracted: { tables: [] }, rawResult: { contents: [] } });
  const recovered = await fetch(`${base}/api/analyses/${created.id}`).then(response => response.json());
  assert.equal(recovered.status, 'succeeded');
  assert.deepEqual(recovered.result, { tables: [] });
  assert.equal(recovered.drillHistory.policyVersion, 1);
  assert.equal(recovered.drillHistory.status, 'needs_review');
  assert.equal(recovered.drillHistory.fabricEligible, false);
  const ready = await fetch(`${base}/api/config`).then(response => response.json());
  assert.equal(ready.enabled, true);
  assert.equal(ready.uploads, 'ready');
  assert.equal((await fetch(`${base}/api/health`).then(response => response.json())).uploads, 'ready');
  assert.equal((await fetch(`${base}/api/analyses`, { method: 'POST', headers, body })).status, 202);
  assert.equal(analyses, 2);
});

test('recovery unlocks only after a confirmed terminal state, and never resets the original reservation', async t => {
  for (const uncertain of [false, true]) {
    const base = await serve(t, {
      config: { ...config, lifetimeRequests: 1 },
      analyzer: {
        analyze: async () => {
          const error = new AppError(504, 'analysis_timeout', 'Checking.', { uncertain: true });
          error.operation = 'private-only';
          throw error;
        },
        reconcile: async () => { throw new AppError(502, uncertain ? 'poll_failed' : 'analysis_failed', 'Unavailable.', { uncertain }); },
      },
    });
    const job = await fetch(`${base}/api/analyses`, { method: 'POST', headers, body }).then(response => response.json());
    const state = await fetch(`${base}/api/analyses/${job.id}`).then(response => response.json());
    assert.equal(state.status, 'failed');
    assert.equal(state.error.code, uncertain ? 'recovery_unresolved' : 'analysis_failed');
    const current = await fetch(`${base}/api/config`).then(response => response.json());
    assert.equal(current.enabled, !uncertain);
    assert.equal(current.uploads, uncertain ? 'paused' : 'ready');
    const retry = await fetch(`${base}/api/analyses`, { method: 'POST', headers, body });
    assert.equal(retry.status, uncertain ? 503 : 429);
    if (!uncertain) assert.equal((await retry.json()).error.code, 'usage_limit');
  }
});

test('KOC routes to kocAnalyzer, other declines without calling extractors, and classifier errors stay distinct', async t => {
  let pttepCalls = 0;
  let kocCalls = 0;
  let mode = 'KOC';
  const kocExtracted = { tables: [{ name: 'Document 1', rows: [{ path: 'well_id', value: 'SYN-KOC', confidence: 0.95, sources: [] }] }], truncated: false, warnings: false };
  const base = await serve(t, {
    analyzer: { analyze: async () => { pttepCalls += 1; return { extracted: { tables: [] }, rawResult: { contents: [] } }; } },
    kocAnalyzer: { analyze: async () => { kocCalls += 1; return { extracted: kocExtracted, rawResult: { contents: [{ unit: 'inch', pages: [{ pageNumber: 1, width: 8.5, height: 11 }], fields: {} }] } }; } },
    classifier: {
      classify: async () => {
        if (mode === 'KOC') return { ...kocClassification };
        if (mode === 'other') return { ...otherClassification };
        throw new AppError(502, 'classification_failed', 'Classifier failed.');
      },
    },
  });

  // KOC -> routes to kocAnalyzer, never calls PTTEP v5 extractor
  const kocCreated = await fetch(`${base}/api/analyses`, { method: 'POST', headers, body }).then(r => r.json());
  const kocJob = await fetch(`${base}/api/analyses/${kocCreated.id}`).then(r => r.json());
  assert.equal(kocJob.status, 'succeeded');
  assert.equal(kocJob.classification.documentType, 'KOC');
  assert.equal(kocJob.classification.route, 'extract_koc');
  assert.deepEqual(kocJob.result, kocExtracted);
  assert.equal(kocJob.drillHistory.policyVersion, 1);
  assert.equal(kocCalls, 1);
  assert.equal(pttepCalls, 0);

  // other -> succeeded (declined), neither extractor called
  mode = 'other';
  const otherCreated = await fetch(`${base}/api/analyses`, { method: 'POST', headers, body }).then(r => r.json());
  const otherJob = await fetch(`${base}/api/analyses/${otherCreated.id}`).then(r => r.json());
  assert.equal(otherJob.status, 'succeeded');
  assert.equal(otherJob.classification.documentType, 'other');
  assert.equal(otherJob.classification.route, 'declined');
  assert.equal(otherJob.result, null);

  // Classifier service failure -> failed (distinct from successful 'other')
  mode = 'error';
  const errCreated = await fetch(`${base}/api/analyses`, { method: 'POST', headers, body }).then(r => r.json());
  const errJob = await fetch(`${base}/api/analyses/${errCreated.id}`).then(r => r.json());
  assert.equal(errJob.status, 'failed');
  assert.equal(errJob.classification, null);
  assert.equal(errJob.error.code, 'classification_failed');
  assert.equal(kocCalls, 1);
  assert.equal(pttepCalls, 0);
});

test('missing classifier fails closed with 503 and Stage 1 recovery stays strictly GET-only', async t => {
  let extractorCalls = 0;
  const closedBase = await serve(t, {
    classifier: null,
    analyzer: { analyze: async () => { extractorCalls += 1; } },
  });
  const blocked = await fetch(`${closedBase}/api/analyses`, { method: 'POST', headers, body });
  assert.equal(blocked.status, 503);
  assert.equal((await blocked.json()).error.code, 'classifier_unavailable');
  assert.equal(extractorCalls, 0);

  // Stage 1 timeout recovering as a supported route (PTTEP or KOC) never launches a hidden paid Stage 2 POST
  let resolveRecovery;
  const op = `${config.endpoint}/contentunderstanding/analyzerResults/stage1-op?api-version=2025-11-01`;
  const recBase = await serve(t, {
    analyzer: { analyze: async () => { extractorCalls += 1; } },
    classifier: {
      classify: async () => {
        const err = new AppError(504, 'analysis_timeout', 'Classifying...', { uncertain: true });
        err.operation = op;
        err.stage = 'classify';
        throw err;
      },
      reconcile: async () => new Promise(r => { resolveRecovery = r; }),
    },
  });
  const created = await fetch(`${recBase}/api/analyses`, { method: 'POST', headers, body }).then(r => r.json());
  assert.equal((await fetch(`${recBase}/api/analyses/${created.id}`).then(r => r.json())).status, 'recovering');
  resolveRecovery({ ...pttepClassification });
  const recovered = await fetch(`${recBase}/api/analyses/${created.id}`).then(r => r.json());
  assert.equal(recovered.status, 'failed');
  assert.equal(recovered.classification.documentType, 'PTTEP');
  assert.equal(recovered.error.code, 'classification_recovered_extract_skipped');
  assert.equal(extractorCalls, 0);
  assert.equal((await fetch(`${recBase}/api/config`).then(r => r.json())).uploads, 'ready');

  // Stage 1 timeout recovering as KOC also remains strictly GET-only
  const createdKoc = await fetch(`${recBase}/api/analyses`, { method: 'POST', headers, body }).then(r => r.json());
  assert.equal((await fetch(`${recBase}/api/analyses/${createdKoc.id}`).then(r => r.json())).status, 'recovering');
  resolveRecovery({ ...kocClassification });
  const recoveredKoc = await fetch(`${recBase}/api/analyses/${createdKoc.id}`).then(r => r.json());
  assert.equal(recoveredKoc.status, 'failed');
  assert.equal(recoveredKoc.classification.documentType, 'KOC');
  assert.equal(recoveredKoc.error.code, 'classification_recovered_extract_skipped');
  assert.equal(extractorCalls, 0);
  assert.equal((await fetch(`${recBase}/api/config`).then(r => r.json())).uploads, 'ready');

  // Stage 2 KOC timeout recovers via kocAnalyzer.reconcile (not PTTEP analyzer) and runs KOC drill-history assessment
  let resolveKocStage2;
  let kocReconciles = 0;
  let pttepReconciles = 0;
  const kocOp = `${config.endpoint}/contentunderstanding/analyzerResults/koc-stage2-op?api-version=2025-11-01`;
  const kocStage2Base = await serve(t, {
    classifier: { classify: async () => ({ ...kocClassification }) },
    analyzer: { analyze: async () => { throw new Error('PTTEP must not run'); }, reconcile: async () => { pttepReconciles += 1; } },
    kocAnalyzer: {
      analyze: async () => {
        const err = new AppError(504, 'analysis_timeout', 'Checking KOC...', { uncertain: true });
        err.operation = kocOp;
        throw err;
      },
      reconcile: async opUrl => {
        assert.equal(opUrl, kocOp);
        kocReconciles += 1;
        return new Promise(r => { resolveKocStage2 = r; });
      },
    },
  });
  const kocS2Created = await fetch(`${kocStage2Base}/api/analyses`, { method: 'POST', headers, body }).then(r => r.json());
  assert.equal((await fetch(`${kocStage2Base}/api/analyses/${kocS2Created.id}`).then(r => r.json())).status, 'recovering');
  resolveKocStage2({ extracted: { tables: [] }, rawResult: { contents: [{ unit: 'inch', pages: [{ pageNumber: 1, width: 8.5, height: 11 }], fields: {} }] } });
  const kocS2Done = await fetch(`${kocStage2Base}/api/analyses/${kocS2Created.id}`).then(r => r.json());
  assert.equal(kocS2Done.status, 'succeeded');
  assert.equal(kocS2Done.classification.documentType, 'KOC');
  assert.equal(kocS2Done.drillHistory.status, 'needs_review');
  assert.equal(kocReconciles, 1);
  assert.equal(pttepReconciles, 0);

  // Stage 2 page-quota exhaustion after Stage 1 PTTEP classification fails cleanly without calling v4
  const quotaBase = await serve(t, {
    config: { ...config, hourlyPages: 1, dailyPages: 1, lifetimePages: 1 },
    analyzer: { analyze: async () => { extractorCalls += 1; } },
  });
  const qCreated = await fetch(`${quotaBase}/api/analyses`, { method: 'POST', headers, body }).then(r => r.json());
  const qJob = await fetch(`${quotaBase}/api/analyses/${qCreated.id}`).then(r => r.json());
  assert.equal(qJob.status, 'failed');
  assert.equal(qJob.error.code, 'usage_limit');
  assert.equal(qJob.classification.documentType, 'PTTEP');
  assert.equal(extractorCalls, 0);

  // Near-zero remaining timeout budget after Stage 1 rejects cleanly without calling v4 or pausing backend
  let clock = 0;
  const budgetBase = await serve(t, {
    now: () => clock,
    analyzer: { analyze: async () => { extractorCalls += 1; } },
    classifier: { classify: async () => { clock += config.analysisTimeoutMs - 500; return { ...pttepClassification }; } },
  });
  const bCreated = await fetch(`${budgetBase}/api/analyses`, { method: 'POST', headers, body }).then(r => r.json());
  const bJob = await fetch(`${budgetBase}/api/analyses/${bCreated.id}`).then(r => r.json());
  assert.equal(bJob.status, 'failed');
  assert.equal(bJob.error.code, 'stage2_budget_exhausted');
  assert.equal(extractorCalls, 0);
  assert.equal((await fetch(`${budgetBase}/api/config`).then(r => r.json())).uploads, 'ready');
});
