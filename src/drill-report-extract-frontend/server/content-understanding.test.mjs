import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ContentUnderstanding, validateOperationLocation, readBoundedJson } from './content-understanding.mjs';
import { readConfig } from './config.mjs';

const config = readConfig({});
const location = `${config.endpoint}/contentunderstanding/analyzerResults/result-123?api-version=${config.apiVersion}`;
const credential = { getToken: async scope => {
  assert.equal(scope, 'https://cognitiveservices.azure.com/.default');
  return { token: 'test-only-token' };
} };

test('uses binary analyzeBinary, authenticates only fixed URLs, and polls actual confidence', async () => {
  const calls = [];
  const bytes = Buffer.from('%PDF-test');
  const client = new ContentUnderstanding(config, credential, {
    delay: async () => {},
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (calls.length === 1) return new Response(null, { status: 202, headers: { 'Operation-Location': location } });
      return Response.json({ status: 'Succeeded', result: { contents: [{ fields: {
        Well: { type: 'string', valueString: 'Synthetic', confidence: 0.93 },
      } }] } });
    },
  });
  const result = await client.analyze(bytes);
  assert.match(calls[0].url, /:analyzeBinary\?api-version=2026-06-01-preview&allowInputTruncation=false$/);
  assert.equal(calls[0].options.body, bytes);
  assert.equal(calls[0].options.headers['Content-Type'], 'application/pdf');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer test-only-token');
  assert.equal(calls[0].options.redirect, 'error');
  assert.equal(calls[1].url, location);
  assert.equal(result.tables[0].rows[0].confidence, 0.93);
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

test('bounds poll attempts and pauses on uncertain timeout', async () => {
  let calls = 0;
  const client = new ContentUnderstanding(config, credential, {
    delay: async () => {},
    fetchImpl: async () => {
      calls += 1;
      return calls === 1
        ? new Response(null, { status: 202, headers: { 'Operation-Location': location } })
        : Response.json({ status: 'Running' });
    },
  });
  await assert.rejects(client.analyze(Buffer.from('test')), { code: 'analysis_timeout', uncertain: true });
  assert.equal(calls, 101);
});

test('caps upstream response bytes', async () => {
  await assert.rejects(readBoundedJson(new Response('123456'), 5), { code: 'result_too_large' });
});
