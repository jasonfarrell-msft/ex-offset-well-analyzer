import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createApp } from './app.mjs';
import { readConfig } from './config.mjs';
import { AppError } from './errors.mjs';

const config = readConfig({ ANALYSIS_ENABLED: 'true' });
const headers = { Origin: config.publicOrigin, 'X-Drill-Upload': '1', 'Content-Type': 'application/pdf' };
const body = Buffer.from('%PDF-test');
async function serve(t, options = {}) {
  const server = createApp({
    config, analyzer: { analyze: async () => ({ extracted: { tables: [] }, rawResult: { contents: [] } }) },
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

test('admits only one upload, returns opaque expiring no-store results, and never saves', async t => {
  let complete;
  let clock = 0;
  const result = { tables: [{ name: 'Document 1', rows: [{ path: 'Well', value: 'Synthetic', confidence: 0.9 }] }] };
  const base = await serve(t, {
    now: () => clock,
    analyzer: { analyze: () => new Promise(resolve => { complete = resolve; }) },
  });

  const created = await fetch(`${base}/api/analyses`, { method: 'POST', headers, body });
  assert.equal(created.status, 202);
  const job = await created.json();
  assert.match(job.id, /^[\w-]{43}$/);
  assert.equal((await fetch(`${base}/api/analyses`, { method: 'POST', headers, body })).status, 429);
  complete({ extracted: result, rawResult: { contents: [] } });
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
  assert.deepEqual(state, { status: 'recovering' });
  assert.equal(JSON.stringify(state).includes(operation), false);
  assert.equal((await fetch(`${base}/api/config`).then(response => response.json())).uploads, 'recovering');
  assert.equal((await fetch(`${base}/api/analyses`, { method: 'POST', headers, body })).status, 503);
  assert.equal(analyses, 1);
  resolve({ extracted: { tables: [] }, rawResult: { contents: [] } });
  assert.deepEqual(await fetch(`${base}/api/analyses/${created.id}`).then(response => response.json()), {
    status: 'succeeded', result: { tables: [] },
  });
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
