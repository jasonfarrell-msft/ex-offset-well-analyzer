import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { request } from 'node:http';
import { createHash } from 'node:crypto';
import { createApp } from './app.mjs';
import { readConfig } from './config.mjs';
import { extractTables } from './results.mjs';
import { AppError } from './errors.mjs';
import { createBronzeEnvelope, createProcessingGate, readProcessBody, sanitizeSourceFileName, sanitizeBundleLineage, validateProcessData } from './processing.mjs';
import { FabricProcessor, PROCESS_MAX_BYTES } from './fabric.mjs';

const config = readConfig({ ANALYSIS_ENABLED: 'true' });
const headers = { Origin: config.publicOrigin, 'X-Drill-Process': '1', 'Content-Type': 'application/json' };
const fabricConfig = {
  workspaceId: '33333333-3333-4333-8333-333333333333',
  lakehouseId: '44444444-4444-4444-8444-444444444444',
};
const credential = { getToken: async () => ({ token: 'synthetic-token' }) };
const rawResult = { contents: [{
  unit: 'inch', pages: [{ pageNumber: 1, width: 8.5, height: 11 }],
  fields: {
    Well: { type: 'string', valueString: 'Synthetic é', confidence: 0, source: 'D(1,1,1,2,2);invalid' },
    well_id: { type: 'string', valueString: 'SYN-WELL-01', confidence: 0.96, source: 'D(1,0.5,0.5,2,0.3)' },
    report_date: { type: 'date', valueDate: '2026-12-09', confidence: 0.95, source: 'D(1,0.5,0.9,2,0.3)' },
    reported_drilling_hours: { type: 'number', valueNumber: 12.5, confidence: 0.94, source: 'D(1,0.5,1.3,1,0.3)' },
    comments: {
      type: 'array',
      valueArray: [{
        type: 'object',
        valueObject: {
          activity_kind: { type: 'string', valueString: 'new_formation_drilling', confidence: 0.92, source: 'D(1,0.5,2.0,3,0.4)' },
          comment: { type: 'string', valueString: 'Drilled 8-1/2" hole from 1500 mMD to 1650 mMD', confidence: 0.92, source: 'D(1,0.5,2.0,3,0.4)' },
        },
      }],
    },
  },
  tables: [{ rowCount: 1, columnCount: 1, cells: [{ rowIndex: 0, columnIndex: 0, content: 'Full raw cell' }] }],
  markdown: 'Original synthetic analyzer output',
}] };
const result = extractTables(rawResult);
const pttepClassification = {
  documentType: 'PTTEP', route: 'extract_pttep',
  classifierAnalyzerId: config.classifierAnalyzerId,
  classifierApiVersion: config.classifierApiVersion,
  classifierProjectName: config.classifierProjectName,
  structureVerified: true, reasonCode: 'pttep_verified',
};
async function serve(t, options = {}) {
  const server = createApp({
    config, analyzer: { analyze: async () => ({ extracted: structuredClone(result), rawResult: structuredClone(rawResult) }) },
    classifier: { classify: async () => ({ ...pttepClassification }) },
    readiness: { ready: true }, validate: async () => 1,
    processor: { process: async () => {} }, ...options,
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const analyze = async (extraHeaders = {}) => {
    const response = await fetch(`${base}/api/analyses`, { method: 'POST',
      headers: { Origin: config.publicOrigin, 'X-Drill-Upload': '1', 'Content-Type': 'application/pdf', ...extraHeaders }, body: '%PDF-synthetic' });
    assert.equal(response.status, 202);
    return (await response.json()).id;
  };
  const process = (body, extraHeaders = {}) => fetch(`${base}/api/process`, {
    method: 'POST', headers: { ...headers, ...extraHeaders }, body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { base, analyze, process };
}

test('lands authoritative metadata, complete normalized and raw results once; duplicates do not rewrite', async t => {
  const writes = [];
  let clock = Date.parse('2026-12-09T12:00:00Z');
  const { base, analyze, process } = await serve(t, {
    now: () => clock, validate: async () => 3,
    processor: { process: async data => { writes.push(data); } },
  });
  assert.equal((await fetch(`${base}/api/config`).then(r => r.json())).processingEnabled, true);
  const analysisId = await analyze({ 'X-Drill-File-Name': encodeURIComponent('C:\\fakepath\\synthetic-report.pdf') });
  clock += 10_000;
  for (const status of [201, 200]) {
    const response = await process({ analysisId, data: result });
    assert.equal(response.status, status);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('access-control-allow-origin'), null);
    assert.deepEqual(await response.json(), { status: 'succeeded' });
  }
  assert.equal(writes.length, 1);
  const envelope = writes[0];
  assert.match(envelope.metadata.docId, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
  assert.deepEqual(envelope, {
    metadata: {
      docId: envelope.metadata.docId, fileName: 'synthetic-report.pdf', contentType: 'application/pdf',
      fileSizeBytes: Buffer.byteLength('%PDF-synthetic'), fileSha256: createHash('sha256').update('%PDF-synthetic').digest('hex'),
      pageCount: 3, uploadedBy: 'anonymous', analyzerId: config.analyzerId, apiVersion: config.apiVersion,
      classifiedAt: '2026-12-09T12:00:00.000Z',
      documentType: 'PTTEP',
      classificationRoute: 'extract_pttep',
      classifierAnalyzerId: config.classifierAnalyzerId,
      classifierApiVersion: config.classifierApiVersion,
      classifierProjectName: config.classifierProjectName,
      analyzedAt: '2026-12-09T12:00:00.000Z', sentAt: '2026-12-09T12:00:10.000Z',
    },
    extracted: result, rawResult,
  });
  const state = await fetch(`${base}/api/analyses/${analysisId}`).then(response => response.json());
  assert.equal(state.status, 'succeeded');
  assert.deepEqual(state.result, result);
  assert.equal(state.drillHistory.policyVersion, 1);
  assert.equal(state.drillHistory.status, 'drilling_evidence');
  assert.equal(state.drillHistory.fabricEligible, true);
  assert.equal(Object.hasOwn(envelope, 'drillHistory'), false);
});

test('eligible KOC report processes to Fabric with KOC metadata while ineligible KOC and other are rejected 422', async t => {
  const writes = [];
  let pttepCalls = 0;
  let kocCalls = 0;
  const kocEligibleRaw = { contents: [{
    unit: 'inch', pages: [{ pageNumber: 1, width: 8.5, height: 11 }],
    fields: {
      well_id: { type: 'string', valueString: 'SYN-KOC-01', confidence: 0.95, source: 'D(1,0.5,0.5,2,0.3)' },
      report_date: { type: 'date', valueDate: '2020-01-04', confidence: 0.9, source: 'D(1,0.5,0.8,2,0.3)' },
      reported_drilling_hours: { type: 'number', valueNumber: 16, confidence: 0.92, source: 'D(1,0.5,1.1,1,0.3)' },
      hours_trips: { type: 'number', valueNumber: 4, confidence: 0.92, source: 'D(1,1.6,1.1,1,0.3)' },
      hours_other: { type: 'number', valueNumber: 4, confidence: 0.92, source: 'D(1,2.7,1.1,1,0.3)' },
      depth_unit: { type: 'string', valueString: 'ft', confidence: 0.9, source: 'D(1,0.5,1.4,1,0.3)' },
      operations: { type: 'array', valueArray: [
        { type: 'object', valueObject: {
          hours: { type: 'number', valueNumber: 16, confidence: 0.9, source: 'D(1,0.5,2.0,1,0.3)' },
          description: { type: 'string', valueString: 'Drilled 8-1/2 in. hole from 5020 ft to 5340 ft', confidence: 0.9, source: 'D(1,1.5,2.0,3,0.3)' },
          activity_kind: { type: 'string', valueString: 'new_formation_drilling', confidence: 0.9, source: 'D(1,1.5,2.0,3,0.3)' },
          new_hole_from_md: { type: 'number', valueNumber: 5020, confidence: 0.9, source: 'D(1,2.0,2.0,1,0.3)' },
          new_hole_to_md: { type: 'number', valueNumber: 5340, confidence: 0.9, source: 'D(1,3.0,2.0,1,0.3)' },
        } },
        { type: 'object', valueObject: {
          hours: { type: 'number', valueNumber: 8, confidence: 0.9, source: 'D(1,0.5,2.5,1,0.3)' },
          description: { type: 'string', valueString: 'Circulate and survey', confidence: 0.9, source: 'D(1,1.5,2.5,3,0.3)' },
          activity_kind: { type: 'string', valueString: 'other', confidence: 0.9, source: 'D(1,1.5,2.5,3,0.3)' },
        } },
      ] },
    },
  }] };
  const kocEligibleResult = extractTables(kocEligibleRaw);
  const kocRigMoveRaw = { contents: [{
    unit: 'inch', pages: [{ pageNumber: 1, width: 8.5, height: 11 }],
    fields: {
      well_id: { type: 'string', valueString: 'SYN-KOC-M2', confidence: 0.95, source: 'D(1,0.5,0.5,2,0.3)' },
      report_date: { type: 'date', valueDate: '2020-01-01', confidence: 0.9, source: 'D(1,0.5,0.8,2,0.3)' },
      reported_drilling_hours: { type: 'number', valueNumber: 0, confidence: 0.92, source: 'D(1,0.5,1.1,1,0.3)' },
      hours_trips: { type: 'number', valueNumber: 0, confidence: 0.92, source: 'D(1,1.6,1.1,1,0.3)' },
      hours_other: { type: 'number', valueNumber: 24, confidence: 0.92, source: 'D(1,2.7,1.1,1,0.3)' },
      operations: { type: 'array', valueArray: [{ type: 'object', valueObject: {
        hours: { type: 'number', valueNumber: 24, confidence: 0.9, source: 'D(1,0.5,2.0,1,0.3)' },
        description: { type: 'string', valueString: 'Move rig to new location', confidence: 0.9, source: 'D(1,1.5,2.0,3,0.3)' },
        activity_kind: { type: 'string', valueString: 'rig_move', confidence: 0.9, source: 'D(1,1.5,2.0,3,0.3)' },
      } }] },
    },
  }] };
  const kocRigMoveResult = extractTables(kocRigMoveRaw);

  let mode = 'koc_eligible';
  const { analyze, process } = await serve(t, {
    analyzer: { analyze: async () => { pttepCalls += 1; return { extracted: structuredClone(result), rawResult: structuredClone(rawResult) }; } },
    kocAnalyzer: {
      analyze: async () => {
        kocCalls += 1;
        return mode === 'koc_eligible'
          ? { extracted: structuredClone(kocEligibleResult), rawResult: structuredClone(kocEligibleRaw) }
          : { extracted: structuredClone(kocRigMoveResult), rawResult: structuredClone(kocRigMoveRaw) };
      },
    },
    classifier: {
      classify: async () => mode === 'other'
        ? { documentType: 'other', route: 'declined', classifierAnalyzerId: config.classifierAnalyzerId, classifierApiVersion: config.classifierApiVersion, classifierProjectName: config.classifierProjectName, structureVerified: true, reasonCode: 'other_unrecognized' }
        : { documentType: 'KOC', route: 'extract_koc', classifierAnalyzerId: config.classifierAnalyzerId, classifierApiVersion: config.classifierApiVersion, classifierProjectName: config.classifierProjectName, structureVerified: true, reasonCode: 'koc_verified' },
    },
    processor: { process: async env => { writes.push(env); } },
  });

  // Eligible KOC -> 201 with KOC Bronze metadata
  const eligibleId = await analyze();
  const okRes = await process({ analysisId: eligibleId, data: kocEligibleResult });
  assert.equal(okRes.status, 201);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].metadata.documentType, 'KOC');
  assert.equal(writes[0].metadata.classificationRoute, 'extract_koc');
  assert.equal(writes[0].metadata.analyzerId, 'koc_drill_report_v1');
  assert.equal(writes[0].metadata.apiVersion, '2025-11-01');
  assert.deepEqual(Object.keys(writes[0]).sort(), ['extracted', 'metadata', 'rawResult']);

  // Rig-move-only KOC -> 422 report_not_eligible
  mode = 'koc_move';
  const moveId = await analyze();
  const moveRes = await process({ analysisId: moveId, data: kocRigMoveResult });
  assert.equal(moveRes.status, 422);
  assert.equal((await moveRes.json()).error.code, 'report_not_eligible');

  // Other -> 422 report_type_not_supported even with spoofed filename or allowNeedsReviewOverride
  mode = 'other';
  const otherId = await analyze({ 'X-Drill-File-Name': encodeURIComponent('PTTEP-spoofed.pdf') });
  const otherRes = await process({ analysisId: otherId, data: result, allowNeedsReviewOverride: true });
  assert.equal(otherRes.status, 422);
  assert.equal((await otherRes.json()).error.code, 'report_type_not_supported');
  assert.equal(kocCalls, 2);
  assert.equal(pttepCalls, 0);
  assert.equal(writes.length, 1);
});

test('POST /api/process allows explicit reviewer override for held PTTEP/KOC reports with provenance, and blocks rig_move_only even with override', async t => {
  const writes = [];
  let clock = Date.parse('2026-12-11T14:00:00Z');
  const needsReviewRaw = { contents: [{
    unit: 'inch', pages: [{ pageNumber: 1, width: 8.5, height: 11 }],
    fields: {
      well_id: { type: 'string', valueString: 'SYN-HOLD-01', confidence: 0.95, source: 'D(1,0.5,0.5,2,0.3)' },
      report_date: { type: 'date', valueDate: '2026-12-11', confidence: 0.95, source: 'D(1,0.5,0.8,2,0.3)' },
      reported_drilling_hours: { type: 'number', valueNumber: 0, confidence: 0.92, source: 'D(1,0.5,1.1,1,0.3)' },
      reporting_period_hours: { type: 'number', valueNumber: 24, confidence: 0.92, source: 'D(1,1.6,1.1,1,0.3)' },
      comments: { type: 'array', valueArray: [{ type: 'object', valueObject: {
        activity_kind: { type: 'string', valueString: 'other', confidence: 0.9, source: 'D(1,0.5,2.0,3,0.3)' },
        comment: { type: 'string', valueString: 'Run 9-5/8" casing and cement', confidence: 0.9, source: 'D(1,0.5,2.0,3,0.3)' },
        duration_value: { type: 'number', valueNumber: 24, confidence: 0.9, source: 'D(1,0.5,2.0,1,0.3)' },
        duration_unit: { type: 'string', valueString: 'hrs', confidence: 0.9, source: 'D(1,1.5,2.0,1,0.3)' },
      } }] },
    },
  }] };
  const heldDrillingRaw = { contents: [{
    unit: 'inch', pages: [{ pageNumber: 1, width: 8.5, height: 11 }],
    fields: {
      well_id: { type: 'string', valueString: 'SYN-NODATE-02', confidence: 0.95, source: 'D(1,0.5,0.5,2,0.3)' },
      reported_drilling_hours: { type: 'number', valueNumber: 12, confidence: 0.92, source: 'D(1,0.5,1.1,1,0.3)' },
      comments: { type: 'array', valueArray: [{ type: 'object', valueObject: {
        activity_kind: { type: 'string', valueString: 'new_formation_drilling', confidence: 0.9, source: 'D(1,0.5,2.0,3,0.3)' },
        comment: { type: 'string', valueString: 'Drilled 8-1/2" hole from 1500 mMD to 1650 mMD', confidence: 0.9, source: 'D(1,0.5,2.0,3,0.3)' },
      } }] },
    },
  }] };
  const rigMoveRaw = { contents: [{
    unit: 'inch', pages: [{ pageNumber: 1, width: 8.5, height: 11 }],
    fields: {
      well_id: { type: 'string', valueString: 'SYN-MOVE-03', confidence: 0.95, source: 'D(1,0.5,0.5,2,0.3)' },
      report_date: { type: 'date', valueDate: '2026-12-11', confidence: 0.95, source: 'D(1,0.5,0.8,2,0.3)' },
      reported_drilling_hours: { type: 'number', valueNumber: 0, confidence: 0.92, source: 'D(1,0.5,1.1,1,0.3)' },
      reporting_period_hours: { type: 'number', valueNumber: 24, confidence: 0.92, source: 'D(1,1.6,1.1,1,0.3)' },
      comments: { type: 'array', valueArray: [{ type: 'object', valueObject: {
        activity_kind: { type: 'string', valueString: 'rig_move', confidence: 0.9, source: 'D(1,0.5,2.0,3,0.3)' },
        comment: { type: 'string', valueString: 'Move rig to new location', confidence: 0.9, source: 'D(1,0.5,2.0,3,0.3)' },
        duration_value: { type: 'number', valueNumber: 24, confidence: 0.9, source: 'D(1,0.5,2.0,1,0.3)' },
        duration_unit: { type: 'string', valueString: 'hrs', confidence: 0.9, source: 'D(1,1.5,2.0,1,0.3)' },
      } }] },
    },
  }] };

  const scenarios = [
    { raw: needsReviewRaw, extracted: extractTables(needsReviewRaw) },
    { raw: heldDrillingRaw, extracted: extractTables(heldDrillingRaw) },
    { raw: rigMoveRaw, extracted: extractTables(rigMoveRaw) },
  ];
  let idx = 0;
  const { analyze, process } = await serve(t, {
    now: () => clock,
    analyzer: { analyze: async () => { const s = scenarios[idx++]; return { extracted: structuredClone(s.extracted), rawResult: structuredClone(s.raw) }; } },
    processor: { process: async env => { writes.push(env); } },
  });

  // 1. needs_review: rejected without override, rejected with control-char note, accepted with override + note + replay 200
  const holdId = await analyze();
  assert.equal((await process({ analysisId: holdId, data: scenarios[0].extracted })).status, 422);
  assert.equal((await process({ analysisId: holdId, data: scenarios[0].extracted, allowNeedsReviewOverride: true, overrideNote: 'bad\nnote' })).status, 400);
  assert.equal((await process({ analysisId: holdId, data: scenarios[0].extracted, allowNeedsReviewOverride: true, overrideNote: '  Verified against original PDF  ' })).status, 201);
  assert.equal((await process({ analysisId: holdId, data: scenarios[0].extracted, allowNeedsReviewOverride: true })).status, 200);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].metadata.eligibilityOverride, true);
  assert.equal(writes[0].metadata.originalEligibilityStatus, 'needs_review');
  assert.ok(writes[0].metadata.originalEligibilityReasons.includes('non_drilling_activity_requires_review'));
  assert.equal(writes[0].metadata.overriddenAt, '2026-12-11T14:00:00.000Z');
  assert.equal(writes[0].metadata.overrideNote, 'Verified against original PDF');
  assert.deepEqual(Object.keys(writes[0]).sort(), ['extracted', 'metadata', 'rawResult']);

  // 2. drilling_evidence held for missing_report_date: accepted with allowNeedsReviewOverride: true
  const noDateId = await analyze();
  assert.equal((await process({ analysisId: noDateId, data: scenarios[1].extracted })).status, 422);
  assert.equal((await process({ analysisId: noDateId, data: scenarios[1].extracted, allowNeedsReviewOverride: true })).status, 201);
  assert.equal(writes.length, 2);
  assert.equal(writes[1].metadata.eligibilityOverride, true);
  assert.equal(writes[1].metadata.originalEligibilityStatus, 'drilling_evidence');
  assert.ok(writes[1].metadata.originalEligibilityReasons.includes('missing_report_date'));
  assert.equal(Object.hasOwn(writes[1].metadata, 'overrideNote'), false);

  // 3. rig_move_only: strictly rejected 422 EVEN WITH allowNeedsReviewOverride: true
  const moveId = await analyze();
  const moveRes = await process({ analysisId: moveId, data: scenarios[2].extracted, allowNeedsReviewOverride: true });
  assert.equal(moveRes.status, 422);
  assert.equal((await moveRes.json()).error.code, 'report_not_eligible');
  assert.equal(writes.length, 2);
});

test('enforces server-side Fabric eligibility with 422 report_not_eligible without consuming quota or calling processor', async t => {
  const ineligibleCases = [
    {
      name: 'rig_move_only',
      expectedStatus: 'rig_move_only',
      raw: { contents: [{
        unit: 'inch', pages: [{ pageNumber: 1, width: 8.5, height: 11 }],
        fields: {
          well_id: { type: 'string', valueString: 'SYN-RM-01', confidence: 0.95, source: 'D(1,0.5,0.5,2,0.3)' },
          report_date: { type: 'date', valueDate: '2026-12-09', confidence: 0.95, source: 'D(1,0.5,0.9,2,0.3)' },
          reported_drilling_hours: { type: 'number', valueNumber: 0, confidence: 0.95, source: 'D(1,0.5,1.3,1,0.3)' },
          reporting_period_hours: { type: 'number', valueNumber: 24, confidence: 0.95, source: 'D(1,0.5,1.6,1,0.3)' },
          comments: { type: 'array', valueArray: [{ type: 'object', valueObject: {
            activity_kind: { type: 'string', valueString: 'rig_move', confidence: 0.95, source: 'D(1,0.5,2.0,3,0.4)' },
            comment: { type: 'string', valueString: 'Skidded rig to slot B', confidence: 0.95, source: 'D(1,0.5,2.0,3,0.4)' },
            duration_value: { type: 'number', valueNumber: 24, confidence: 0.95, source: 'D(1,0.5,2.0,3,0.4)' },
            duration_unit: { type: 'string', valueString: 'hrs', confidence: 0.95, source: 'D(1,0.5,2.0,3,0.4)' },
          } }] },
        },
      }] },
    },
    {
      name: 'drilling_held_missing_date',
      expectedStatus: 'drilling_evidence',
      raw: { contents: [{
        unit: 'inch', pages: [{ pageNumber: 1, width: 8.5, height: 11 }],
        fields: {
          well_id: { type: 'string', valueString: 'SYN-HELD-01', confidence: 0.95, source: 'D(1,0.5,0.5,2,0.3)' },
          reported_drilling_hours: { type: 'number', valueNumber: 12, confidence: 0.95, source: 'D(1,0.5,1.3,1,0.3)' },
          comments: { type: 'array', valueArray: [{ type: 'object', valueObject: {
            activity_kind: { type: 'string', valueString: 'new_formation_drilling', confidence: 0.95, source: 'D(1,0.5,2.0,3,0.4)' },
            comment: { type: 'string', valueString: 'Drilled 8-1/2" hole from 1500 mMD to 1650 mMD', confidence: 0.95, source: 'D(1,0.5,2.0,3,0.4)' },
          } }] },
        },
      }] },
    },
    {
      name: 'needs_review_legacy_v4',
      expectedStatus: 'needs_review',
      raw: { contents: [{
        unit: 'inch', pages: [{ pageNumber: 1, width: 8.5, height: 11 }],
        fields: { well_id: { type: 'string', valueString: 'SYN-V4-01', confidence: 0.95, source: 'D(1,0.5,0.5,2,0.3)' } },
      }] },
    },
  ];
  for (const item of ineligibleCases) {
    let writes = 0;
    const itemResult = extractTables(item.raw);
    const { base, analyze, process } = await serve(t, {
      config: { ...config, lifetimeRequests: 2 },
      analyzer: { analyze: async () => ({ extracted: structuredClone(itemResult), rawResult: structuredClone(item.raw) }) },
      processor: { process: async () => { writes += 1; } },
    });
    const analysisId = await analyze();
    const state = await fetch(`${base}/api/analyses/${analysisId}`).then(r => r.json());
    assert.equal(state.drillHistory.status, item.expectedStatus, item.name);
    assert.equal(state.drillHistory.fabricEligible, false, item.name);
    // Rejects client-supplied drillHistory override with 400
    const override = await process({ analysisId, data: itemResult, drillHistory: { fabricEligible: true } });
    assert.equal(override.status, 400, item.name);
    // Rejects direct /api/process call with 422 report_not_eligible
    const rejected = await process({ analysisId, data: itemResult });
    assert.equal(rejected.status, 422, item.name);
    assert.equal((await rejected.json()).error.code, 'report_not_eligible', item.name);
    assert.equal(writes, 0, item.name);
    // Processing remains available (not quarantined) after 422 policy rejection
    assert.equal((await fetch(`${base}/api/config`).then(r => r.json())).processingEnabled, true, item.name);
  }
});

test('recovered ineligible job computes drillHistory and is rejected with 422 without Fabric write', async t => {
  let writes = 0;
  let recover;
  const heldRaw = { contents: [{
    unit: 'inch', pages: [{ pageNumber: 1, width: 8.5, height: 11 }],
    fields: { well_id: { type: 'string', valueString: 'SYN-REC-HELD', confidence: 0.9, source: 'D(1,0.5,0.5,2,0.3)' } },
  }] };
  const heldResult = extractTables(heldRaw);
  const { base, analyze, process } = await serve(t, {
    analyzer: {
      analyze: async () => {
        const error = new AppError(504, 'analysis_timeout', 'Checking.', { uncertain: true });
        error.operation = 'private-operation';
        throw error;
      },
      reconcile: () => new Promise(resolve => { recover = resolve; }),
    },
    processor: { process: async () => { writes += 1; } },
  });
  const analysisId = await analyze();
  recover({ extracted: structuredClone(heldResult), rawResult: structuredClone(heldRaw) });
  await new Promise(resolve => setImmediate(resolve));
  const state = await fetch(`${base}/api/analyses/${analysisId}`).then(r => r.json());
  assert.equal(state.status, 'succeeded');
  assert.equal(state.drillHistory.status, 'needs_review');
  assert.equal(state.drillHistory.fabricEligible, false);
  const rejected = await process({ analysisId, data: heldResult });
  assert.equal(rejected.status, 422);
  assert.equal((await rejected.json()).error.code, 'report_not_eligible');
  assert.equal(writes, 0);
});

test('optional source filename is decoded once, basename-only, safe and bounded; invalid headers become null', () => {
  for (const header of [undefined, [], '', '..', 'bad%XX.pdf', 'report%00.pdf', 'line%0abreak.pdf', 'x'.repeat(2049)]) {
    assert.equal(sanitizeSourceFileName(header), null);
  }
  assert.equal(sanitizeSourceFileName(encodeURIComponent('../../report <script>é.pdf')), 'report _script__.pdf');
  assert.equal(sanitizeSourceFileName(encodeURIComponent('C:\\fakepath\\report.pdf')), 'report.pdf');
  assert.equal(sanitizeSourceFileName('a'.repeat(250)), 'a'.repeat(180));
  assert.equal(sanitizeSourceFileName('a'.repeat(256)), null);
  assert.equal(sanitizeSourceFileName('report%252fescape.pdf'), 'report_2fescape.pdf');
});

test('dynamic well_id survives normalized extraction and Bronze envelope assembly', () => {
  const rawResult = { contents: [{
    unit: 'inch',
    pages: [{ pageNumber: 1, width: 8.5, height: 11 }],
    fields: {
      well_id: {
        type: 'string',
        valueString: 'SYN-A_123-OLD',
        confidence: 0.958,
        source: 'D(1,0.1634352941,0.1368272727,0.1654235294,0.0176080909)',
      },
    },
  }] };
  const extracted = extractTables(rawResult);
  const envelope = createBronzeEnvelope({
    metadata: { docId: '55555555-5555-4555-8555-555555555555' },
    result: extracted,
    rawResult,
  }, '2026-12-10T20:10:00.000Z');
  assert.equal(envelope.extracted.tables[0].rows[0].path, 'well_id');
  assert.equal(envelope.extracted.tables[0].rows[0].value, 'SYN-A_123-OLD');
  assert.equal(envelope.extracted.tables[0].rows[0].confidence, 0.958);
  assert.equal(envelope.extracted.tables[0].rows[0].sources[0].pageNumber, 1);
  assert.equal(envelope.rawResult.contents[0].fields.well_id.valueString, 'SYN-A_123-OLD');
});

test('BG-1633-style 31-report lineage headers pass real server sanitization', () => {
  const sha = '0123456789abcdef'.repeat(4);
  for (let index = 1; index <= 31; index += 1) {
    const lineage = sanitizeBundleLineage({
      'x-drill-bundle-name': encodeURIComponent('BG-1633.pdf'),
      'x-drill-bundle-sha256': sha,
      'x-drill-report-index': String(index),
      'x-drill-report-total': '31',
      'x-drill-report-label': encodeURIComponent(`Report ${index}`),
      'x-drill-source-start': String((index - 1) * 2 + 1),
      'x-drill-source-end': String(index * 2),
    });
    assert.equal(lineage.bundleName, 'BG-1633.pdf');
    assert.equal(lineage.bundleSha256, sha);
    assert.equal(lineage.reportIndex, index);
    assert.equal(lineage.reportTotal, 31);
    assert.equal(lineage.reportLabel, `Report ${index}`);
    assert.equal(lineage.sourcePageStart, (index - 1) * 2 + 1);
    assert.equal(lineage.sourcePageEnd, index * 2);
  }
});

test('bundle lineage headers are sanitized and bounded before Bronze metadata storage', () => {
  const sha = '0123456789abcdef'.repeat(4);
  assert.deepEqual(sanitizeBundleLineage({
    'x-drill-bundle-name': encodeURIComponent('C:\\fakepath\\bundle.pdf'),
    'x-drill-bundle-sha256': sha,
    'x-drill-report-index': '3',
    'x-drill-report-total': '31',
    'x-drill-report-label': 'Report%20A',
    'x-drill-source-start': '5',
    'x-drill-source-end': '6',
  }), {
    bundleName: 'bundle.pdf',
    bundleSha256: sha,
    reportIndex: 3,
    reportTotal: 31,
    reportLabel: 'Report A',
    sourcePageStart: 5,
    sourcePageEnd: 6,
  });
  for (const headers of [
    { 'x-drill-bundle-sha256': 'not-hex', 'x-drill-report-index': '1', 'x-drill-report-total': '1', 'x-drill-source-start': '1', 'x-drill-source-end': '1' },
    { 'x-drill-bundle-sha256': sha, 'x-drill-report-index': '32', 'x-drill-report-total': '31', 'x-drill-source-start': '1', 'x-drill-source-end': '1' },
    { 'x-drill-bundle-sha256': sha, 'x-drill-report-index': '1', 'x-drill-report-total': '1', 'x-drill-source-start': '2', 'x-drill-source-end': '1' },
  ]) assert.throws(() => sanitizeBundleLineage(headers), { code: 'invalid_bundle_lineage' });
});

test('missing or invalid filename remains null while verified byte lineage is still stored', async t => {
  for (const header of [undefined, 'bad%XX.pdf']) {
    let envelope;
    const { analyze, process } = await serve(t, { processor: { process: async data => { envelope = data; } } });
    const analysisId = await analyze(header ? { 'X-Drill-File-Name': header } : {});
    assert.equal((await process({ analysisId, data: result })).status, 201);
    assert.equal(envelope.metadata.fileName, null);
    assert.equal(envelope.metadata.fileSizeBytes, 14);
    assert.equal(envelope.metadata.fileSha256, createHash('sha256').update('%PDF-synthetic').digest('hex'));
  }
});

test('recovered success retains the original upload lineage and full raw result without another billable POST', async t => {
  let clock = Date.parse('2026-12-09T12:00:00Z');
  let recover;
  let envelope;
  const recovery = new Promise(resolve => { recover = resolve; });
  const { base, analyze, process } = await serve(t, {
    now: () => clock,
    analyzer: {
      analyze: async () => {
        const error = new AppError(504, 'analysis_timeout', 'Checking.', { uncertain: true });
        error.operation = 'private-operation';
        throw error;
      },
      reconcile: () => recovery,
    },
    processor: { process: async data => { envelope = data; } },
  });
  const analysisId = await analyze({ 'X-Drill-File-Name': 'original.pdf' });
  assert.equal((await fetch(`${base}/api/analyses/${analysisId}`).then(r => r.json())).status, 'recovering');
  clock += 300_000;
  recover({ extracted: result, rawResult });
  await new Promise(resolve => setImmediate(resolve));
  clock += 1000;
  assert.equal((await process({ analysisId, data: result })).status, 201);
  assert.equal(envelope.metadata.analyzedAt, '2026-12-09T12:05:00.000Z');
  assert.equal(envelope.metadata.sentAt, '2026-12-09T12:05:01.000Z');
  assert.equal(envelope.metadata.fileName, 'original.pdf');
  assert.deepEqual(envelope.rawResult, rawResult);
});

test('422 policy rejection does not consume processing quota before a later eligible publication', async t => {
  let writes = 0;
  let call = 0;
  const ineligibleRaw = { contents: [{
    unit: 'inch', pages: [{ pageNumber: 1, width: 8.5, height: 11 }],
    fields: { well_id: { type: 'string', valueString: 'SYN-NO-DRILL', confidence: 0.9, source: 'D(1,0.5,0.5,2,0.3)' } },
  }] };
  const ineligibleResult = extractTables(ineligibleRaw);
  const { analyze, process } = await serve(t, {
    config: { ...config, lifetimeRequests: 2 },
    analyzer: {
      analyze: async () => {
        call += 1;
        return call === 1
          ? { extracted: structuredClone(ineligibleResult), rawResult: structuredClone(ineligibleRaw) }
          : { extracted: structuredClone(result), rawResult: structuredClone(rawResult) };
      },
    },
    processor: { process: async () => { writes += 1; } },
  });
  const firstId = await analyze();
  const secondId = await analyze();
  // Send two 422 rejections before the eligible write: if 422 reserved processing quota,
  // lifetimeRequests = 2 would reject secondId with 429 quota_exceeded.
  assert.equal((await process({ analysisId: firstId, data: ineligibleResult })).status, 422);
  assert.equal((await process({ analysisId: firstId, data: ineligibleResult })).status, 422);
  assert.equal((await process({ analysisId: secondId, data: result })).status, 201);
  assert.equal(writes, 1);
});

test('full Bronze envelope cap rejects before Fabric access without truncation or quarantine', async t => {
  let writes = 0;
  const largeRaw = structuredClone(rawResult);
  largeRaw.contents[0].markdown = 'x'.repeat(PROCESS_MAX_BYTES - Buffer.byteLength(JSON.stringify(largeRaw)) - 100);
  assert.ok(Buffer.byteLength(JSON.stringify(largeRaw)) < PROCESS_MAX_BYTES);
  const { base, analyze, process } = await serve(t, {
    analyzer: { analyze: async () => ({ extracted: result, rawResult: largeRaw }) },
    processor: { process: async () => { writes += 1; } },
  });
  const analysisId = await analyze();
  const response = await process({ analysisId, data: result });
  assert.equal(response.status, 413);
  assert.match((await response.json()).error.message, /complete Bronze JSON/);
  assert.equal(writes, 0);
  assert.equal((await fetch(`${base}/api/config`).then(r => r.json())).processingEnabled, true);
  const retained = await fetch(`${base}/api/analyses/${analysisId}`).then(r => r.json());
  assert.deepEqual(Object.keys(retained).sort(), ['classification', 'drillHistory', 'result', 'stage', 'status']);
  assert.equal(retained.status, 'succeeded');
  assert.deepEqual(retained.result, result);
});

test('Bronze envelope measures the exact UTF8 serialized boundary and rejects missing raw data', () => {
  const job = { metadata: { docId: '55555555-5555-4555-8555-555555555555' }, result, rawResult: { padding: '' } };
  const sentAt = '2026-12-09T12:00:00.000Z';
  const emptyBytes = Buffer.byteLength(JSON.stringify(createBronzeEnvelope(job, sentAt)));
  job.rawResult.padding = 'é'.repeat(Math.floor((PROCESS_MAX_BYTES - emptyBytes) / 2));
  job.rawResult.padding += 'x'.repeat(PROCESS_MAX_BYTES - emptyBytes - Buffer.byteLength(job.rawResult.padding));
  assert.equal(Buffer.byteLength(JSON.stringify(createBronzeEnvelope(job, sentAt))), PROCESS_MAX_BYTES);
  job.rawResult.padding += 'x';
  assert.throws(() => createBronzeEnvelope(job, sentAt), { status: 413, code: 'process_limit' });
  job.rawResult = null;
  assert.throws(() => createBronzeEnvelope(job, sentAt), { status: 503, code: 'processing_source_unavailable' });
});

test('fails closed without a processor but extraction still works', async t => {
  const { base, analyze, process } = await serve(t, { processor: null });
  assert.equal((await fetch(`${base}/api/config`).then(r => r.json())).processingEnabled, false);
  const analysisId = await analyze();
  assert.equal((await process({ analysisId, data: result })).status, 503);
});

test('201 and duplicate 200 follow confirmed DFS publication only; job publication context stays private', async t => {
  let acknowledge;
  let began;
  let calls = 0;
  let publication;
  let landed;
  const started = new Promise(resolve => { began = resolve; });
  const acknowledgement = new Promise(resolve => { acknowledge = resolve; });
  const processor = new FabricProcessor(fabricConfig, credential, { fetchImpl: async (address, options) => {
    calls += 1;
    if (new URL(address).searchParams.get('action') === 'append') landed = JSON.parse(options.body.toString('utf8'));
    if (calls === 5) { began(); await acknowledgement; }
    return new Response(null, { status: [201, 201, 202, 200, 201][calls - 1] });
  } });
  const { base, analyze, process } = await serve(t, { processor: { process: (data, context) => {
    publication = context;
    return processor.process(data, context);
  } } });
  const analysisId = await analyze();
  let succeeded = false;
  const pending = process({ analysisId, data: result }).then(response => { succeeded = true; return response; });
  await started;
  assert.equal(succeeded, false);
  assert.equal(publication.phase, 'publish_pending');
  assert.equal((await process({ analysisId, data: result })).status, 429);
  const retained = await fetch(`${base}/api/analyses/${analysisId}`).then(response => response.json());
  assert.deepEqual(Object.keys(retained).sort(), ['classification', 'drillHistory', 'result', 'stage', 'status']);
  assert.equal(retained.status, 'succeeded');
  assert.deepEqual(retained.result, result);
  acknowledge();
  const response = await pending;
  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), { status: 'succeeded' });
  assert.equal(publication.phase, 'published');
  assert.deepEqual(landed.extracted, result);
  assert.deepEqual(landed.rawResult, rawResult);
  assert.equal(landed.metadata.fileSha256, createHash('sha256').update('%PDF-synthetic').digest('hex'));
  assert.ok(publication.destinationPath.endsWith(`/drill-report-extraction-${landed.metadata.docId}.json`));
  assert.match(publication.destinationPath, /\/Files\/bronze\//);
  const duplicate = await process({ analysisId, data: result });
  assert.equal(duplicate.status, 200);
  assert.deepEqual(await duplicate.json(), { status: 'succeeded' });
  assert.equal(calls, 5);
});

test('unconfirmed DFS rename status, lost response or deadline quarantines all further writes without leaking paths', async t => {
  const logs = [];
  t.mock.method(console, 'error', message => { logs.push(JSON.parse(message)); });
  for (const outcome of ['status', 'network', 'deadline']) {
    let calls = 0;
    let publication;
    const processor = new FabricProcessor(fabricConfig, credential, {
      timeoutMs: outcome === 'deadline' ? 100 : 40_000,
      fetchImpl: async () => {
        calls += 1;
        if (calls < 5) return new Response(null, { status: [201, 201, 202, 200][calls - 1] });
        if (outcome === 'network') throw Error('private upstream content and credentials');
        if (outcome === 'deadline') return new Promise(() => {});
        return new Response(null, { status: 202 }); // Not the required rename 201.
      },
    });
    const { base, analyze, process } = await serve(t, { processor: { process: (data, context) => {
      publication = context;
      return processor.process(data, context);
    } } });
    const analysisId = await analyze();
    const response = await process({ analysisId, data: result });
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { error: {
      code: 'processing_failed', message: 'Processing could not be confirmed. Do not retry; contact the operator.',
    } });
    assert.equal(publication.phase, 'publish_pending');
    assert.match(publication.stagingPath, /\.pending$/);
    assert.match(publication.destinationPath, /\.json$/);
    assert.equal((await process({ analysisId, data: result })).status, 503);
    const nextId = await analyze();
    assert.equal((await process({ analysisId: nextId, data: result })).status, 503);
    const state = await fetch(`${base}/api/config`).then(r => r.json());
    assert.equal(state.processingEnabled, false);
    const retained = await fetch(`${base}/api/analyses/${analysisId}`).then(r => r.json());
    assert.deepEqual(Object.keys(retained).sort(), ['classification', 'drillHistory', 'result', 'stage', 'status']);
    assert.equal(retained.status, 'succeeded');
    assert.deepEqual(retained.result, result);
    assert.equal(calls, 5);
  }
  assert.ok(logs.every(entry => entry.event === 'request_failed'
    && ['processing_failed', 'processing_unavailable'].includes(entry.code)
    && Object.keys(entry).length === 2));
});

test('ANALYSIS_ENABLED=false disables processing configuration and admission even with a configured processor', async t => {
  const disabled = readConfig({ ANALYSIS_ENABLED: 'false' });
  let writes = 0;
  const { base, process } = await serve(t, {
    config: disabled, processor: { process: async () => { writes += 1; } },
  });
  const state = await fetch(`${base}/api/config`).then(response => response.json());
  assert.equal(state.processingEnabled, false);
  assert.equal(state.enabled, false);
  const response = await process({ analysisId: 'a'.repeat(43), data: result });
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error.code, 'processing_unavailable');
  assert.equal(writes, 0);
  const gate = createProcessingGate(disabled);
  assert.throws(() => gate.acquire(), { status: 503, code: 'analysis_paused' });
  assert.equal(gate.totalRequests, 0);
});

test('rejects origin/header/type/compression/oversized/malformed input before any write', async t => {
  let writes = 0;
  const { process } = await serve(t, { processor: { process: async () => { writes += 1; } } });
  for (const [body, extra, status] of [
    [{}, { Origin: 'https://untrusted.invalid' }, 403],
    [{}, { Origin: '' }, 403],
    [{}, { 'X-Drill-Process': '' }, 403],
    [{}, { 'X-Drill-Process': '01' }, 403],
    [{}, { 'Content-Type': 'text/plain' }, 415],
    [{}, { 'Content-Encoding': 'gzip' }, 415],
    ['x'.repeat(PROCESS_MAX_BYTES + 1), {}, 413],
    ['{', {}, 400],
    ['null', {}, 400],
    [{}, {}, 400],
  ]) assert.equal((await process(body, extra)).status, status);
  assert.equal(writes, 0);
});

test('strict result schema bounds fields and grounding while preserving all normalized data', () => {
  const body = { analysisId: 'a'.repeat(43), data: result };
  assert.deepEqual(validateProcessData(body), body);
  const page62 = structuredClone(body);
  page62.data.tables[0].rows[0].sources = [{ pageNumber: 62, polygon: [0, 0, 1, 0, 1, 1, 0, 1], width: 8.5, height: 11, unit: 'inch' }];
  assert.deepEqual(validateProcessData(page62), page62);
  const mutations = [
    b => { b.filename = 'not-allowed.pdf'; },
    b => { b.data.url = 'https://untrusted.invalid'; },
    b => { delete b.data.warnings; },
    b => { b.data.tables[0].rows[0].confidence = 1.1; },
    b => { b.data.tables[0].rows[0].value = 'x'.repeat(4013); },
    b => { b.data.tables[0].rows[0].path = 'x'.repeat(1001); },
    b => { b.data.tables[0].rows[0].sourceIncomplete = false; },
    b => { b.data.tables[0].rows[0].sources[0].pageNumber = 63; },
    b => { b.data.tables[0].rows[0].sources[0].polygon[0] = -1; },
    b => { b.data.tables[0].rows[0].sources[0].width = 0; },
    b => { b.data.tables[0].rows[0].sources[0].unit = 'url'; },
    b => { b.data.tables[0].rows = Array(2001).fill(b.data.tables[0].rows[0]); },
    b => { b.data.tables[0].rows[0].sources = Array(33).fill(b.data.tables[0].rows[0].sources[0]); },
  ];
  for (const mutate of mutations) {
    const changed = structuredClone(body);
    mutate(changed);
    assert.throws(() => validateProcessData(changed), { code: 'invalid_process_data' });
  }
});

test('requires a retained succeeded capability and unchanged values, confidences and grounding', async t => {
  let clock = 0;
  let writes = 0;
  const { analyze, process } = await serve(t, {
    now: () => clock, processor: { process: async () => { writes += 1; } },
  });
  const analysisId = await analyze();
  assert.equal((await process({ analysisId: 'a'.repeat(43), data: result })).status, 404);
  for (const mutate of [
    data => { data.tables[0].rows[0].value = 'Forgery'; },
    data => { data.tables[0].rows[0].confidence = 1; },
    data => { data.tables[0].rows[0].sources = []; },
    data => { data.truncated = true; },
  ]) {
    const data = structuredClone(result);
    mutate(data);
    assert.equal((await process({ analysisId, data })).status, 409);
  }
  clock = config.retentionMs + 1;
  assert.equal((await process({ analysisId, data: result })).status, 404);
  assert.equal(writes, 0);
});

test('running, failed and recovering analyses cannot be processed', async t => {
  for (const mode of ['running', 'failed', 'recovering']) {
    const analyzer = {
      analyze: mode === 'running' ? () => new Promise(() => {}) : async () => {
        const error = new AppError(502, 'synthetic_failure', 'Synthetic failure.', { uncertain: mode === 'recovering' });
        if (mode === 'recovering') error.operation = 'synthetic-operation';
        throw error;
      },
      reconcile: () => new Promise(() => {}),
    };
    const { analyze, process } = await serve(t, { analyzer, processor: { process: () => assert.fail('must not write') } });
    const analysisId = await analyze();
    assert.equal((await process({ analysisId, data: result })).status, 409);
  }
});

test('concurrent requests are rejected and expiry during a write never reinserts a job', async t => {
  let finish;
  let began;
  let clock = 0;
  const started = new Promise(resolve => { began = resolve; });
  const { base, analyze, process } = await serve(t, {
    now: () => clock, processor: { process: () => { began(); return new Promise(resolve => { finish = resolve; }); } },
  });
  const analysisId = await analyze();
  const first = process({ analysisId, data: result });
  await started;
  assert.equal((await process({ analysisId, data: result })).status, 429);
  clock = config.retentionMs + 1;
  assert.equal((await fetch(`${base}/api/analyses/${analysisId}`)).status, 404);
  finish();
  assert.equal((await first).status, 201);
  assert.equal((await process({ analysisId, data: result })).status, 404);
});

test('ambiguous writes quarantine processing globally; extraction remains available and errors stay private', async t => {
  let writes = 0;
  const { base, analyze, process } = await serve(t, { processor: { process: async () => {
    writes += 1;
    throw Error('private upstream credential, operation URL and document');
  } } });
  const analysisId = await analyze();
  const response = await process({ analysisId, data: result });
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { error: {
    code: 'processing_failed', message: 'Processing could not be confirmed. Do not retry; contact the operator.',
  } });
  assert.equal((await process({ analysisId, data: result })).status, 503);
  const state = await fetch(`${base}/api/config`).then(r => r.json());
  assert.equal(state.processingEnabled, false);
  assert.equal(state.enabled, true);
  await analyze();
  assert.equal(writes, 1);
});

test('a disconnected browser never cancels or retries a write; a confirmed result remains deduplicated', async t => {
  let finish;
  let began;
  let writes = 0;
  const started = new Promise(resolve => { began = resolve; });
  const { base, analyze, process } = await serve(t, { processor: { process: () => {
    writes += 1;
    began();
    return new Promise(resolve => { finish = resolve; });
  } } });
  const analysisId = await analyze();
  const req = request(`${base}/api/process`, { method: 'POST', headers });
  req.on('error', () => {}); // The synthetic browser deliberately closes its own socket.
  req.end(JSON.stringify({ analysisId, data: result }));
  await started;
  const closed = new Promise(resolve => req.once('close', resolve));
  req.destroy();
  await closed;
  assert.equal((await process({ analysisId, data: result })).status, 429);
  finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await process({ analysisId, data: result })).status, 200);
  assert.equal(writes, 1);
});

test('definite failures cannot retry the same job; processing lifetime usage and analysis usage are never refunded', async t => {
  let clock = 0;
  let writes = 0;
  const { base, analyze, process } = await serve(t, {
    config: { ...config, lifetimeRequests: 1 }, now: () => clock,
    processor: { process: async () => { writes += 1; throw new AppError(503, 'synthetic_auth', 'Private text.'); } },
  });
  const analysisId = await analyze();
  assert.equal((await process({ analysisId, data: result })).status, 502);
  assert.equal((await process({ analysisId, data: result })).status, 409);
  clock = 86_400_001;
  // Analysis quota remains exhausted even across rolling windows.
  const secondAnalysis = await fetch(`${base}/api/analyses`, { method: 'POST',
    headers: { Origin: config.publicOrigin, 'X-Drill-Upload': '1', 'Content-Type': 'application/pdf' }, body: '%PDF-synthetic' });
  assert.equal(secondAnalysis.status, 429);
  assert.equal((await secondAnalysis.json()).error.code, 'usage_limit');
  assert.equal(writes, 1);
});

test('processing gate bounds attempt rates and hourly/daily/lifetime write reservations independently', () => {
  let clock = 0;
  const rate = createProcessingGate(config, () => clock);
  for (let i = 0; i < 10; i += 1) { rate.acquire(); rate.release(); }
  assert.throws(() => rate.acquire(), { code: 'rate_limited' });
  clock = 60_001;
  rate.acquire(); rate.release();
  for (const limit of ['hourlyRequests', 'dailyRequests', 'lifetimeRequests']) {
    const gate = createProcessingGate({ ...config, [limit]: 1 }, () => clock);
    gate.acquire(); gate.reserve(1); gate.release();
    gate.acquire();
    assert.throws(() => gate.reserve(1), { code: 'usage_limit' });
    gate.release();
    clock += 86_400_001;
    gate.acquire();
    if (limit === 'lifetimeRequests') assert.throws(() => gate.reserve(1), { code: 'usage_limit' });
    else gate.reserve(1);
    gate.release();
  }
});

test('bounded stream reader rejects chunked excess bytes, malformed UTF8 and aborted streams', async () => {
  await assert.rejects(readProcessBody(Readable.from([Buffer.alloc(PROCESS_MAX_BYTES), Buffer.from('x')])), { status: 413 });
  await assert.rejects(readProcessBody(Readable.from([Buffer.from([0xff])])), { status: 400 });
  const stream = new Readable({ read() { this.emit('aborted'); } });
  await assert.rejects(readProcessBody(stream), { code: 'process_interrupted' });
});

test('request body deadline releases a stalled stream without waiting indefinitely', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stream = new Readable({ read() {} });
  const body = readProcessBody(stream);
  const rejected = assert.rejects(body, { status: 408, code: 'process_timeout' });
  t.mock.timers.tick(10_000);
  await rejected;
  stream.destroy();
});
