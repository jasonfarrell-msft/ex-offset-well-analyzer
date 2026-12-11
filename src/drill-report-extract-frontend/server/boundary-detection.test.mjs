import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { BoundaryDetector, validateBoundaryRequest, validateBoundaryResponse } from './boundary-detection.mjs';
import { readConfig } from './config.mjs';
import { createApp } from './app.mjs';

const config = readConfig({ ANALYSIS_ENABLED: 'true' });

test('validates every page and rejects gaps, overlaps, extra reports and invalid labels', () => {
  const payload = { totalPages: 3, pages: [1, 2, 3].map(pageNumber => ({
    pageNumber, headerText: `header-${pageNumber}`, footerText: `footer-${pageNumber}`,
  })) };
  assert.deepEqual(validateBoundaryRequest(payload, config), payload);
  assert.throws(() => validateBoundaryRequest({ totalPages: 3, pages: [] }, config), { code: 'invalid_boundary_request' });
  assert.throws(() => validateBoundaryRequest({ ...payload, pages: payload.pages.map((page, index) => index === 1 ? { ...page, thumbnailBase64: '%%%bad' } : page) }, config), { code: 'invalid_boundary_request' });
});

test('AI boundaries must cover 1..totalPages contiguously', () => {
  assert.deepEqual(validateBoundaryResponse({
    reports: [
      { startPage: 1, endPage: 2, label: 'Report A' },
      { startPage: 3, endPage: 3, label: 'Report B' },
    ],
  }, 3), {
    reports: [
      { startPage: 1, endPage: 2, label: 'Report A' },
      { startPage: 3, endPage: 3, label: 'Report B' },
    ],
  });
  assert.throws(() => validateBoundaryResponse({ reports: [{ startPage: 1, endPage: 2, label: 'A' }] }, 3), { code: 'boundary_result_invalid' });
  assert.throws(() => validateBoundaryResponse({ reports: [{ startPage: 1, endPage: 3, label: 'A' }, { startPage: 4, endPage: 4, label: 'B' }] }, 3), { code: 'boundary_result_invalid' });
});

test('BoundaryDetector uses Azure Identity and structured JSON, never a browser credential', async () => {
  let received;
  const credential = { getToken: async scope => { assert.equal(scope, 'https://cognitiveservices.azure.com/.default'); return { token: 'synthetic-private-token' }; } };
  const detector = new BoundaryDetector({ ...config, boundaryTimeoutMs: 1000 }, credential, {
    fetchImpl: async (url, options) => {
      received = { url, options };
      return new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ reports: [{ startPage: 1, endPage: 2, label: 'Synthetic' }] }) } }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });
  const result = await detector.detect({
    totalPages: 2,
    pages: [{ pageNumber: 1, headerText: 'H1', footerText: 'F1' }, { pageNumber: 2, headerText: 'H2', footerText: 'F2' }],
  });
  assert.deepEqual(result.reports, [{ startPage: 1, endPage: 2, label: 'Synthetic' }]);
  assert.match(received.url, /\/openai\/deployments\/gpt-5\.4-mini\/chat\/completions\?api-version=2024-10-21$/);
  assert.equal(received.options.headers.Authorization, 'Bearer synthetic-private-token');
  assert.equal(JSON.parse(received.options.body).response_format.type, 'json_schema');
});

test('BoundaryDetector fails closed on invalid AI coverage and transport failure', async () => {
  const credential = { getToken: async () => ({ token: 'synthetic-private-token' }) };
  for (const fetchImpl of [
    async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ reports: [{ startPage: 1, endPage: 1, label: 'A' }] }) } }] }), { status: 200 }),
    async () => { throw new Error('private upstream text'); },
  ]) {
    const detector = new BoundaryDetector({ ...config, boundaryTimeoutMs: 1000 }, credential, { fetchImpl });
    await assert.rejects(detector.detect({ totalPages: 2, pages: [
      { pageNumber: 1, headerText: '', footerText: '' },
      { pageNumber: 2, headerText: '', footerText: '' },
    ] }), error => ['boundary_result_invalid', 'boundary_upstream'].includes(error.code));
  }
});

test('detect-boundaries route requires same-origin upload protection and bounded valid JSON', async t => {
  const app = createApp({
    config: { ...config, boundaryAttemptsPerMinute: 100 },
    analyzer: { analyze: async () => ({ extracted: { tables: [] }, rawResult: { contents: [] } }) },
    readiness: { ready: true },
    boundaryDetector: { detect: async payload => ({
      reports: [{ startPage: 1, endPage: payload.totalPages, label: 'Synthetic report' }],
    }) },
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const payload = { totalPages: 2, pages: [
    { pageNumber: 1, headerText: 'H1', footerText: 'F1' },
    { pageNumber: 2, headerText: 'H2', footerText: 'F2' },
  ] };
  const valid = await fetch(`${base}/api/detect-boundaries`, {
    method: 'POST',
    headers: { Origin: config.publicOrigin, 'X-Drill-Upload': '1', 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  assert.equal(valid.status, 200);
  assert.deepEqual(await valid.json(), { reports: [{ startPage: 1, endPage: 2, label: 'Synthetic report' }] });
  assert.equal((await fetch(`${base}/api/detect-boundaries`, {
    method: 'POST', headers: { Origin: 'https://untrusted.invalid', 'X-Drill-Upload': '1', 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })).status, 403);
  assert.equal((await fetch(`${base}/api/detect-boundaries`, {
    method: 'POST', headers: { Origin: config.publicOrigin, 'X-Drill-Upload': '1', 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' },
    body: JSON.stringify(payload),
  })).status, 415);
  assert.equal((await fetch(`${base}/api/detect-boundaries`, {
    method: 'POST', headers: { Origin: config.publicOrigin, 'X-Drill-Upload': '1', 'Content-Type': 'application/json' },
    body: Buffer.alloc(config.boundaryMaxBytes + 1),
  })).status, 413);
});
