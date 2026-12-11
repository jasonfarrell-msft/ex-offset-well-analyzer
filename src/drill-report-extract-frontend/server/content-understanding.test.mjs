import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ContentUnderstanding, validateOperationLocation, readBoundedJson } from './content-understanding.mjs';
import { readConfig } from './config.mjs';
import { publicError } from './errors.mjs';

const config = readConfig({});
const location = `${config.endpoint}/contentunderstanding/analyzerResults/result-123?api-version=${config.apiVersion}`;
const credential = { getToken: async scope => {
  assert.equal(scope, 'https://cognitiveservices.azure.com/.default');
  return { token: 'test-only-token' };
} };

test('uses binary analyzeBinary, authenticates only fixed URLs, and polls actual confidence', async () => {
  const calls = [];
  const bytes = Buffer.from('%PDF-test');
  const rawResult = { contents: [{ fields: {
    Well: { type: 'string', valueString: 'Synthetic', confidence: 0.93, source: 'D(1,1,1,2,2)' },
    Notes: { type: 'string', valueString: 'x'.repeat(5000), confidence: 0.7 },
  }, tables: [{ rowCount: 1, columnCount: 1, cells: [{ content: 'Raw cell', rowIndex: 0, columnIndex: 0 }] }],
  markdown: 'Full raw text' }], warnings: [{ code: 'SyntheticWarning' }] };
  const client = new ContentUnderstanding(config, credential, {
    delay: async () => {},
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (calls.length === 1) return new Response(null, { status: 202, headers: { 'Operation-Location': location } });
      return Response.json({ status: 'Succeeded', result: rawResult });
    },
  });
  const result = await client.analyze(bytes);
  assert.match(calls[0].url, /:analyzeBinary\?api-version=2026-06-01-preview&allowInputTruncation=false$/);
  assert.equal(calls[0].options.body, bytes);
  assert.equal(calls[0].options.headers['Content-Type'], 'application/pdf');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer test-only-token');
  assert.equal(calls[0].options.redirect, 'error');
  assert.equal(calls[1].url, location);
  assert.equal(result.extracted.tables[0].rows[0].confidence, 0.93);
  assert.equal(result.extracted.truncated, true);
  assert.ok(result.extracted.tables[0].rows[1].value.endsWith('[truncated]'));
  assert.equal(result.rawResult.contents[0].fields.Notes.valueString.length, 5000);
  assert.deepEqual(result.rawResult, rawResult);
  const recovered = await client.reconcile(location);
  assert.deepEqual(recovered, result);
  assert.equal(calls.filter(call => call.options.method === 'POST').length, 1);
});

test('rejects untrusted operation locations before sending a bearer token', () => {
  for (const bad of [
    location.replace(config.endpoint, 'https://attacker.invalid'),
    location.replace('https:', 'http:'),
    location.replace('https://', 'https://user:pass@'),
    `${location}&extra=x`,
    `${location}#fragment`,
    location.replace('analyzerResults/result-123', 'analyzers/something'),
    location.replace(config.apiVersion, '2025-11-01'),
    null,
  ]) assert.throws(() => validateOperationLocation(bad, config), { code: 'invalid_operation', uncertain: true });
});

test('does not retry a billable POST after an ambiguous failure', async () => {
  let calls = 0;
  const client = new ContentUnderstanding(config, credential, { fetchImpl: async () => {
    calls += 1;
    throw new TypeError('sensitive upstream message');
  } });
  await assert.rejects(client.analyze(Buffer.from('test')), error => error.uncertain && !error.message.includes('sensitive'));
  assert.equal(calls, 1);
});

for (const status of [200, 201, 204, 301, 302, 500, 503]) {
  test(`unexpected POST ${status} remains uncertain without retrying or polling`, async () => {
    const methods = [];
    const client = new ContentUnderstanding(config, credential, {
      fetchImpl: async (_url, options) => {
        methods.push(options.method ?? 'GET');
        return new Response(null, { status });
      },
    });
    await assert.rejects(client.analyze(Buffer.from('test')), {
      code: 'analysis_rejected', uncertain: true,
    });
    assert.deepEqual(methods, ['POST']);
  });
}

for (const status of [400, 401, 403, 404, 408, 409, 422, 429, 499]) {
  test(`explicit POST ${status} is a confirmed rejection without retrying or polling`, async () => {
    const methods = [];
    const client = new ContentUnderstanding(config, credential, {
      fetchImpl: async (_url, options) => {
        methods.push(options.method ?? 'GET');
        return new Response(null, { status });
      },
    });
    await assert.rejects(client.analyze(Buffer.from('test')), {
      code: 'analysis_rejected', uncertain: false,
    });
    assert.deepEqual(methods, ['POST']);
  });
}

test('continues a documented Running operation beyond five minutes and 100 polls without another POST', async () => {
  let clock = 0;
  let posts = 0;
  let polls = 0;
  const client = new ContentUnderstanding(config, credential, {
    now: () => clock, delay: async ms => { clock += ms; },
    fetchImpl: async (_url, options) => {
      if (options.method === 'POST') {
        posts += 1;
        return new Response(null, { status: 202, headers: { 'Operation-Location': location } });
      }
      polls += 1;
      return Response.json(polls < 130 ? { status: 'Running' } : { status: 'Succeeded', result: { contents: [] } });
    },
  });
  assert.deepEqual((await client.analyze(Buffer.from('test'))).extracted.tables, []);
  assert.equal(posts, 1);
  assert.equal(polls, 130);
  assert.equal(clock, 390_000);
});

test('bounds actual elapsed polling, retains private recovery context and never polls past the deadline', async () => {
  let calls = 0;
  let clock = 0;
  const client = new ContentUnderstanding({ ...config, analysisTimeoutMs: 6000 }, credential, {
    now: () => clock, delay: async ms => { clock += ms; },
    fetchImpl: async () => {
      calls += 1;
      return calls === 1
        ? new Response(null, { status: 202, headers: { 'Operation-Location': location } })
        : Response.json({ status: 'Running' });
    },
  });
  await assert.rejects(client.analyze(Buffer.from('test')), error => {
    assert.equal(error.code, 'analysis_timeout');
    assert.equal(error.uncertain, true);
    assert.equal(error.operation, location);
    assert.equal(JSON.stringify(publicError(error)).includes(location), false);
    return true;
  });
  assert.equal(calls, 2);
  assert.equal(clock, 6000);
});

test('retries only safe GETs after transport, throttling and server failures, honoring Retry-After', async () => {
  let clock = Date.parse('2026-12-01T00:00:00Z');
  const waits = [];
  const methods = [];
  const responses = [
    () => { throw new Error('private token acquisition failure'); },
    () => new Response(null, { status: 429, headers: { 'Retry-After': new Date(clock + 40_000).toUTCString() } }),
    () => new Response(null, { status: 500, headers: { 'Retry-After': '8' } }),
    () => Response.json({ status: 'NotStarted' }),
    () => Response.json({ status: 'Running' }),
    () => Response.json({ status: 'Succeeded', result: { contents: [] } }),
  ];
  const client = new ContentUnderstanding(config, credential, {
    now: () => clock, delay: async ms => { waits.push(ms); clock += ms; },
    fetchImpl: async (_url, options) => {
      methods.push(options.method ?? 'GET');
      return options.method === 'POST'
        ? new Response(null, { status: 202, headers: { 'Operation-Location': location } })
        : responses.shift()();
    },
  });
  await client.analyze(Buffer.from('test'));
  assert.deepEqual(methods, ['POST', 'GET', 'GET', 'GET', 'GET', 'GET', 'GET']);
  assert.deepEqual(waits, [3000, 30_000, 40_000, 8000, 3000, 3000]);
});

test('reconciliation uses only the validated existing operation and is bounded on unresolved status', async () => {
  let clock = 0;
  let calls = 0;
  const client = new ContentUnderstanding({ ...config, recoveryTimeoutMs: 90_000 }, credential, {
    now: () => clock, delay: async ms => { clock += ms; },
    fetchImpl: async (url, options) => {
      assert.equal(url, location);
      assert.equal(options.method, undefined);
      calls += 1;
      return Response.json({ status: 'Running' });
    },
  });
  await assert.rejects(client.reconcile(location.replace(config.endpoint, 'https://attacker.invalid')), { code: 'invalid_operation' });
  assert.equal(calls, 0);
  await assert.rejects(client.reconcile(location), { uncertain: true, code: 'analysis_timeout' });
  assert.equal(clock, 90_000);
  assert.equal(calls, 2);
});

test('reconciliation distinguishes confirmed terminal failure or cancellation from uncertain protocol errors', async () => {
  for (const status of ['Failed', 'Canceled', 'Unexpected']) {
    const client = new ContentUnderstanding(config, credential, {
      delay: async () => {}, fetchImpl: async () => Response.json({ status }),
    });
    await assert.rejects(client.reconcile(location), {
      code: status === 'Unexpected' ? 'unknown_status' : 'analysis_failed',
      uncertain: status === 'Unexpected',
    });
  }
});

test('caps upstream response bytes', async () => {
  await assert.rejects(readBoundedJson(new Response('123456'), 5), { code: 'result_too_large' });
});

test('GA 2025-11-01 KOC extractor omits allowInputTruncation and rejects mismatched preview polling URLs', async () => {
  const seenUrls = [];
  const gaLocation = `${config.endpoint}/contentunderstanding/analyzerResults/koc-op-1?api-version=2025-11-01`;
  const previewLocation = `${config.endpoint}/contentunderstanding/analyzerResults/koc-op-1?api-version=2026-06-01-preview`;
  const kocClient = new ContentUnderstanding(config, credential, {
    analyzerId: config.kocAnalyzerId,
    apiVersion: config.kocApiVersion,
    delay: async () => {},
    fetchImpl: async (url, options = {}) => {
      seenUrls.push({ url, method: options.method ?? 'GET' });
      if (url.endsWith('/contentunderstanding/analyzers/koc_drill_report_v1?api-version=2025-11-01')) {
        return Response.json({ status: 'ready' });
      }
      if (options.method === 'POST') {
        assert.equal(url, `${config.endpoint}/contentunderstanding/analyzers/koc_drill_report_v1:analyzeBinary?api-version=2025-11-01`);
        assert.equal(url.includes('allowInputTruncation'), false);
        return new Response(null, { status: 202, headers: { 'Operation-Location': gaLocation } });
      }
      if (url === gaLocation) {
        return Response.json({ status: 'Succeeded', result: { contents: [] } });
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  await kocClient.verify();
  await kocClient.analyze(Buffer.from('%PDF-koc'));
  assert.equal(seenUrls.filter(u => u.method === 'POST').length, 1);
  await assert.rejects(() => kocClient.reconcile(previewLocation), { code: 'invalid_operation' });
});
