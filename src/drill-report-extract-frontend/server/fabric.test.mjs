import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFabricProcessor, FabricProcessor, readFabricConfig, PROCESS_MAX_BYTES } from './fabric.mjs';

// Deliberately synthetic: never load environment files or acquire real tokens.
const env = {
  FABRIC_TENANT_ID: '11111111-1111-4111-8111-111111111111',
  FABRIC_CLIENT_ID: '22222222-2222-4222-8222-222222222222',
  FABRIC_CLIENT_SECRET: 'synthetic-only-no-valid-credential',
  FABRIC_WORKSPACE_ID: '33333333-3333-4333-8333-333333333333',
  FABRIC_LAKEHOUSE_ID: '44444444-4444-4444-8444-444444444444',
  FABRIC_SERVICE_PRINCIPAL: 'synthetic-principal',
};
const config = readFabricConfig(env);
const credential = { getToken: async () => ({ token: 'synthetic-token' }) };
const bronze = (extracted = {}) => ({
  metadata: { docId: '55555555-5555-4555-8555-555555555555' },
  extracted, rawResult: { contents: [] },
});

// Model namespace publication separately from buffered append and committed flush.
function mockDfs(afterRequest = async () => {}) {
  const files = new Map();
  const directories = new Set();
  const calls = [];
  const fetchImpl = async (address, options) => {
    const url = new URL(address);
    const path = url.pathname;
    const source = options.headers['x-ms-rename-source'];
    const action = source ? 'publish' : url.searchParams.get('resource') === 'directory' ? 'directory'
      : options.method === 'HEAD' ? 'status' : url.searchParams.get('action') ?? 'create';
    calls.push(action);
    let status;
    let headers;
    if (action === 'directory') {
      assert.equal(options.headers['If-None-Match'], '*');
      status = directories.has(path) ? 409 : 201;
      headers = status === 409 ? { 'x-ms-error-code': 'PathAlreadyExists' } : undefined;
      directories.add(path);
    } else if (action === 'status') {
      status = directories.has(path) ? 200 : 404;
      headers = { 'x-ms-resource-type': 'directory' };
    } else if (action === 'create') {
      assert.equal(directories.has(path.slice(0, path.lastIndexOf('/'))), true);
      assert.equal(options.headers['If-None-Match'], '*');
      assert.equal(files.has(path), false);
      files.set(path, { appended: Buffer.alloc(0), committed: Buffer.alloc(0) });
      status = 201;
    } else if (action === 'append') {
      files.get(path).appended = Buffer.from(options.body);
      status = 202;
    } else if (action === 'flush') {
      assert.equal(Number(url.searchParams.get('position')), files.get(path).appended.length);
      assert.equal(url.searchParams.get('close'), 'true');
      files.get(path).committed = files.get(path).appended;
      status = 200;
    } else {
      assert.equal(options.headers['If-None-Match'], '*');
      if (files.has(path)) status = 412;
      else {
        assert.ok(files.get(source).committed.length > 0);
        files.set(path, files.get(source));
        files.delete(source);
        status = 201;
      }
    }
    await afterRequest(action, { files, path, source });
    return new Response(null, { status, headers });
  };
  return { files, calls, fetchImpl, directories };
}

test('requires all six resolved configuration values and valid nonzero GUIDs without throwing', () => {
  assert.equal(createFabricProcessor({}), null);
  for (const key of Object.keys(env)) {
    for (const value of [undefined, '', ' ', '@Microsoft.KeyVault(SecretUri=https://synthetic.invalid/secret)', '<value>', 'replace-me', '${VALUE}']) {
      assert.equal(readFabricConfig({ ...env, [key]: value }), null, key);
    }
  }
  for (const key of ['FABRIC_TENANT_ID', 'FABRIC_CLIENT_ID', 'FABRIC_WORKSPACE_ID', 'FABRIC_LAKEHOUSE_ID']) {
    for (const value of ['not-a-guid', '00000000-0000-0000-0000-000000000000', 'https://untrusted.invalid']) {
      assert.equal(readFabricConfig({ ...env, [key]: value }), null);
    }
  }
  assert.equal(readFabricConfig({ ...env, FABRIC_CLIENT_SECRET: 'short' }), null);
  assert.equal(createFabricProcessor(env, { credentialFactory: () => { throw Error('private configuration'); } }), null);
  const processor = createFabricProcessor(env, { credentialFactory: (tenant, client, secret, options) => {
    assert.equal(tenant, env.FABRIC_TENANT_ID);
    assert.equal(client, env.FABRIC_CLIENT_ID);
    assert.equal(secret, env.FABRIC_CLIENT_SECRET);
    assert.equal(options.retryOptions.maxRetries, 0);
    return credential;
  } });
  assert.ok(processor instanceof FabricProcessor);
});

test('startup diagnostics contain only fixed event/code for configuration or credential failures', t => {
  const events = [];
  t.mock.method(console, 'error', message => { events.push(JSON.parse(message)); });
  let constructions = 0;
  const credentialFactory = () => {
    constructions += 1;
    throw Error('synthetic private exception with credential and configuration details');
  };
  assert.equal(createFabricProcessor({}, { credentialFactory }), null);
  assert.equal(createFabricProcessor({ ...env, FABRIC_CLIENT_SECRET: '@Microsoft.KeyVault(synthetic-private-reference)' }, { credentialFactory }), null);
  assert.equal(constructions, 0);
  assert.equal(createFabricProcessor(env, { credentialFactory }), null);
  assert.equal(constructions, 1);
  assert.deepEqual(events, [
    { event: 'fabric_processor_unavailable', code: 'fabric_config_invalid' },
    { event: 'fabric_processor_unavailable', code: 'fabric_config_invalid' },
    { event: 'fabric_processor_unavailable', code: 'fabric_credential_unavailable' },
  ]);
  assert.ok(createFabricProcessor(env, { credentialFactory: () => credential }));
  assert.equal(events.length, 3);
});

test('DFS stages exclusively, appends UTF8, fully flushes, then publishes with an exclusive rename', async () => {
  const calls = [];
  let tokens = 0;
  const processor = new FabricProcessor(config, { getToken: async (scope, options) => {
    tokens += 1;
    assert.equal(scope, 'https://storage.azure.com/.default');
    assert.ok(options.abortSignal instanceof AbortSignal);
    return { token: 'synthetic-token' };
  } }, { fetchImpl: async (address, options) => {
    calls.push({ url: new URL(address), ...options });
    return new Response(null, { status: [201, 201, 202, 200, 201][(calls.length - 1) % 5] });
  } });
  const data = bronze({ value: 'Synthetic é ⛏', url: 'https://untrusted.invalid/never-follow' });
  const publication = {};
  await processor.process(data, publication);
  assert.equal(tokens, 1);
  assert.deepEqual(calls.map(call => call.method), ['PUT', 'PUT', 'PATCH', 'PATCH', 'PUT']);
  const bytes = Buffer.from(JSON.stringify(data));
  assert.equal(calls[0].url.pathname, `/${config.workspaceId}/${config.lakehouseId}/Files/bronze`);
  assert.equal(calls[0].url.search, '?resource=directory');
  assert.equal(calls[0].headers['If-None-Match'], '*');
  assert.equal(calls[1].url.search, '?resource=file');
  assert.equal(calls[1].headers['If-None-Match'], '*');
  assert.equal(calls[1].headers['x-ms-content-type'], 'application/json');
  assert.equal(calls[2].url.search, '?action=append&position=0');
  assert.deepEqual(calls[2].body, bytes);
  assert.equal(calls[2].headers['Content-Length'], String(bytes.length));
  assert.equal(calls[3].url.search, `?action=flush&position=${bytes.length}&close=true`);
  assert.equal(calls[3].headers['Content-Length'], '0');
  assert.equal(calls[3].body, undefined);
  assert.equal(calls[4].url.search, '?mode=posix');
  assert.equal(calls[4].headers['If-None-Match'], '*');
  assert.equal(calls[4].headers['x-ms-rename-source'], calls[1].url.pathname);
  assert.equal(calls[4].headers['Content-Length'], '0');
  assert.equal(calls[4].body, undefined);
  assert.deepEqual(publication, {
    stagingPath: calls[1].url.pathname, destinationPath: calls[4].url.pathname,
    byteLength: bytes.length, phase: 'published',
  });
  for (const [index, call] of calls.entries()) {
    assert.equal(call.url.origin, 'https://onelake.dfs.fabric.microsoft.com');
    if (index > 0) {
      const extension = index === 4 ? 'json' : 'pending';
      assert.equal(call.url.pathname, `/${config.workspaceId}/${config.lakehouseId}/Files/bronze/drill-report-extraction-${data.metadata.docId}.${extension}`);
      assert.equal(call.url.pathname.replace(/\.(pending|json)$/, ''), calls[1].url.pathname.replace(/\.pending$/, ''));
    }
    assert.equal(call.headers.Authorization, 'Bearer synthetic-token');
    assert.equal(call.headers['x-ms-version'], '2026-10-06');
    assert.equal(call.redirect, 'error');
    assert.ok(call.signal instanceof AbortSignal);
  }
  await processor.process({ ...data, metadata: { docId: '66666666-6666-4666-8666-666666666666' } });
  assert.notEqual(calls[6].url.pathname, calls[1].url.pathname);
});

test('existing Bronze directory is verified without overwriting; conflicts and unknown errors fail closed', async () => {
  for (const [status, code, resourceType, headStatus, succeeds] of [
    [409, 'PathAlreadyExists', 'directory', 200, true],
    [412, 'ConditionNotMet', 'directory', 200, true],
    [409, 'PathAlreadyExists', 'file', 200, false],
    [412, 'ConditionNotMet', null, 200, false],
    [409, 'PathAlreadyExists', 'directory', 404, false],
    [409, 'PathConflict', 'directory', 200, false],
    [412, 'LeaseIdMissing', 'directory', 200, false],
    [409, null, 'directory', 200, false],
    [403, 'AuthorizationFailure', 'directory', 200, false],
  ]) {
    const calls = [];
    const processor = new FabricProcessor(config, credential, { fetchImpl: async (address, options) => {
      calls.push({ address, ...options });
      if (calls.length === 1) return new Response(null, { status, headers: code ? { 'x-ms-error-code': code } : undefined });
      if (calls.length === 2) {
        assert.equal(options.method, 'HEAD');
        assert.equal(new URL(address).search, '?action=getStatus');
        return new Response(null, { status: headStatus, headers: resourceType ? { 'x-ms-resource-type': resourceType } : undefined });
      }
      return new Response(null, { status: [201, 202, 200, 201][calls.length - 3] });
    } });
    if (succeeds) {
      await processor.process(bronze());
      assert.equal(calls.length, 6);
    } else {
      await assert.rejects(processor.process(bronze()), { code: 'processing_failed', uncertain: true });
      assert.ok(calls.length <= 2);
    }
    assert.ok(calls.every(call => !new URL(call.address).pathname.includes('synthetic.pdf')));
    assert.equal(calls[0].headers['If-None-Match'], '*');
  }
});

test('never retries or follows redirects; every failure after starting create is uncertain and sanitized', async () => {
  const statuses = [201, 201, 202, 200, 201];
  for (const stage of [0, 1, 2, 3, 4]) {
    for (const status of [200, 202, 204, 307, 400, 409, 412, 429, 500, 'network']) {
      if (status === statuses[stage]) continue;
      let calls = 0;
      const processor = new FabricProcessor(config, credential, { fetchImpl: async () => {
        const index = calls++;
        if (index === stage) {
          if (status === 'network') throw Error('private upstream content');
          return new Response(status === 204 ? null : 'private upstream content', { status });
        }
        return new Response(null, { status: statuses[index] });
      } });
      await assert.rejects(processor.process(bronze({ tables: [] })), error => {
        assert.equal(error.code, 'processing_failed');
        assert.equal(error.uncertain, true);
        assert.equal(error.message.includes('private'), false);
        return true;
      });
      assert.equal(calls, stage + 1);
    }
  }
});

test('append or flush failure, even after service acceptance, leaves only non-JSON staging artifacts', async () => {
  for (const stage of ['append', 'flush']) {
    const dfs = mockDfs(async action => {
      if (action === stage) throw Error('private upstream failure after accepting the request');
    });
    const publication = {};
    const processor = new FabricProcessor(config, credential, { fetchImpl: dfs.fetchImpl });
    await assert.rejects(processor.process(bronze({ tables: [] }), publication), { uncertain: true });
    assert.deepEqual(dfs.calls, stage === 'append' ? ['directory', 'create', 'append'] : ['directory', 'create', 'append', 'flush']);
    assert.deepEqual([...dfs.files.keys()], [publication.stagingPath]);
    assert.equal(dfs.files.has(publication.destinationPath), false);
    assert.equal(publication.phase, `${stage}_pending`);
    assert.ok([...dfs.files.keys()].every(path => path.endsWith('.pending')));
  }
});

test('success waits for rename acknowledgement and publishes only fully flushed JSON', async () => {
  let acknowledge;
  let began;
  const started = new Promise(resolve => { began = resolve; });
  const acknowledgement = new Promise(resolve => { acknowledge = resolve; });
  const data = bronze({ value: 'Synthetic é ⛏' });
  const bytes = Buffer.from(JSON.stringify(data));
  const publication = {};
  const dfs = mockDfs(async (action, { files, path, source }) => {
    if (action !== 'publish') {
      assert.ok([...files.keys()].every(name => name.endsWith('.pending')));
      return;
    }
    assert.equal(files.has(source), false);
    assert.deepEqual(files.get(path).committed, bytes);
    began();
    await acknowledgement;
  });
  const processor = new FabricProcessor(config, credential, { fetchImpl: dfs.fetchImpl });
  let succeeded = false;
  const pending = processor.process(data, publication).then(() => { succeeded = true; });
  await started;
  assert.equal(succeeded, false);
  assert.equal(publication.phase, 'publish_pending');
  acknowledge();
  await pending;
  assert.equal(succeeded, true);
  assert.equal(publication.phase, 'published');
  assert.deepEqual([...dfs.files.keys()], [publication.destinationPath]);
});

test('an existing final destination is never overwritten by publication', async () => {
  const original = { committed: Buffer.from('existing destination') };
  let destination;
  const dfs = mockDfs(async (action, { files, path }) => {
    if (action === 'flush') {
      destination = path.replace(/\.pending$/, '.json');
      files.set(destination, original);
    }
  });
  const processor = new FabricProcessor(config, credential, { fetchImpl: dfs.fetchImpl });
  const publication = {};
  await assert.rejects(processor.process(bronze({ tables: [] }), publication), { uncertain: true });
  assert.equal(dfs.files.get(destination), original);
  assert.ok(dfs.files.has(publication.stagingPath));
  assert.equal(publication.phase, 'publish_pending');
  assert.deepEqual(dfs.calls, ['directory', 'create', 'append', 'flush', 'publish']);
});

test('late flush or rename acknowledgement cannot continue publishing or report success after the deadline', async () => {
  for (const stage of ['flush', 'publish']) {
    let acknowledge;
    const acknowledgement = new Promise(resolve => { acknowledge = resolve; });
    const dfs = mockDfs(async action => {
      if (action === stage) await acknowledgement;
    });
    const processor = new FabricProcessor(config, credential, { fetchImpl: dfs.fetchImpl, timeoutMs: 20 });
    const publication = {};
    await assert.rejects(processor.process(bronze({ tables: [] }), publication), { uncertain: true });
    const calls = [...dfs.calls];
    acknowledge();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(dfs.calls, calls);
    assert.equal(publication.phase, stage === 'flush' ? 'flush_pending' : 'publish_pending');
    assert.equal(dfs.files.has(publication.destinationPath), stage === 'publish');
    if (stage === 'publish') {
      assert.deepEqual(JSON.parse(dfs.files.get(publication.destinationPath).committed.toString()), bronze({ tables: [] }));
    }
  }
});

test('bounds authentication and write duration even when dependencies ignore abort; no later write after timeout', async () => {
  let resolveToken;
  let calls = 0;
  const processor = new FabricProcessor(config, { getToken: () => new Promise(resolve => { resolveToken = resolve; }) }, {
    timeoutMs: 10, fetchImpl: async () => { calls += 1; },
  });
  await assert.rejects(processor.process(bronze()), { uncertain: false });
  resolveToken({ token: 'synthetic-token' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 0);
  const stuckWrite = new FabricProcessor(config, credential, {
    timeoutMs: 10, fetchImpl: () => { calls += 1; return new Promise(() => {}); },
  });
  await assert.rejects(stuckWrite.process(bronze()), { uncertain: true });
  assert.equal(calls, 1);
});

test('authentication failure and oversized data do not attempt a write', async () => {
  let calls = 0;
  for (const getToken of [async () => null, async () => { throw Error('private token failure'); }]) {
    const processor = new FabricProcessor(config, { getToken }, { fetchImpl: async () => { calls += 1; } });
    await assert.rejects(processor.process(bronze()), { uncertain: false, code: 'processing_failed' });
    await assert.rejects(processor.process(bronze({ value: 'x'.repeat(PROCESS_MAX_BYTES) })), { status: 413 });
  }
  assert.equal(calls, 0);
});

test('only server-generated UUID identifiers can become path segments; filenames cannot select destinations', async () => {
  let calls = 0;
  const processor = new FabricProcessor(config, credential, { fetchImpl: async () => { calls += 1; } });
  for (const docId of ['../../synthetic.pdf', 'https://untrusted.invalid', '', '00000000-0000-0000-0000-000000000000']) {
    await assert.rejects(processor.process({ ...bronze(), metadata: { docId } }), { code: 'invalid_bronze_data' });
  }
  assert.equal(calls, 0);
});
