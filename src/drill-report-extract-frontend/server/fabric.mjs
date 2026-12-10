import { ClientSecretCredential } from '@azure/identity';
import { AppError, logError } from './errors.mjs';

export const PROCESS_MAX_BYTES = 2 * 1024 * 1024;
export const PROCESS_TIMEOUT_MS = 40_000;
const storageScope = 'https://storage.azure.com/.default';
// Latest GA Storage SDK default per Microsoft's Storage versioning documentation.
// OneLake parity lists no version restriction; live OneLake compatibility remains unverified.
const storageVersion = '2026-10-06';
const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const names = ['TENANT_ID', 'CLIENT_ID', 'CLIENT_SECRET', 'WORKSPACE_ID', 'LAKEHOUSE_ID', 'SERVICE_PRINCIPAL'];

export function readFabricConfig(env = process.env) {
  const values = names.map(name => env[`FABRIC_${name}`]);
  if (values.some(value => typeof value !== 'string' || !value.trim() || value !== value.trim()
    || value.length > 4096 || /[\u0000-\u001f\u007f]/.test(value)
    || /@Microsoft\.KeyVault|[<>]|\$\{|\{\{|placeholder|replace.?me|change.?me|your[-_ ]|not[-_ ]set|^pending$|^undefined$|^null$/i.test(value))) return null;
  const [tenantId, clientId, clientSecret, workspaceId, lakehouseId, servicePrincipal] = values;
  if ([tenantId, clientId, workspaceId, lakehouseId].some(value => !guid.test(value)
    || value === '00000000-0000-0000-0000-000000000000') || clientSecret.length < 16) return null;
  return Object.freeze({ tenantId, clientId, clientSecret, workspaceId, lakehouseId, servicePrincipal });
}

export function createFabricProcessor(env = process.env, { credentialFactory = (...args) => new ClientSecretCredential(...args), ...options } = {}) {
  const config = readFabricConfig(env);
  if (!config) {
    logError('fabric_processor_unavailable', new AppError(503, 'fabric_config_invalid', 'Fabric configuration is missing or invalid.'));
    return null;
  }
  try {
    const credential = credentialFactory(config.tenantId, config.clientId, config.clientSecret, {
      retryOptions: { maxRetries: 0 },
      loggingOptions: { enableUnsafeSupportLogging: false },
    });
    return new FabricProcessor(config, credential, options);
  } catch {
    // Invalid credential configuration must not prevent extraction from starting.
    logError('fabric_processor_unavailable', new AppError(503, 'fabric_credential_unavailable', 'Fabric credential construction failed.'));
    return null;
  }
}

export class FabricProcessor {
  constructor(config, credential, { fetchImpl = fetch, timeoutMs = PROCESS_TIMEOUT_MS } = {}) {
    this.config = config;
    this.credential = credential;
    this.fetch = fetchImpl;
    this.timeoutMs = Math.max(1, Math.min(PROCESS_TIMEOUT_MS, timeoutMs));
  }

  async process(data, publication = {}) {
    const docId = data?.metadata?.docId;
    if (typeof docId !== 'string' || !guid.test(docId) || docId === '00000000-0000-0000-0000-000000000000') {
      throw new AppError(400, 'invalid_bronze_data', 'The Bronze document identifier is invalid.');
    }
    const bytes = Buffer.from(JSON.stringify(data), 'utf8');
    if (bytes.length > PROCESS_MAX_BYTES) throw new AppError(413, 'process_limit', 'Extracted data must be at most 2 MiB.');
    const controller = new AbortController();
    let writeStarted = false;
    let timer;
    const failure = () => new AppError(502, 'processing_failed',
      'Processing could not be confirmed. Do not retry; contact the operator.', { uncertain: writeStarted });
    // Race as well as abort: credential/transport implementations must not hold admission forever.
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(failure()); }, this.timeoutMs);
    });
    const write = async () => {
      const token = await this.credential.getToken(storageScope, { abortSignal: controller.signal });
      if (!token?.token || /[\r\n]/.test(token.token)) throw failure();
      const { workspaceId, lakehouseId } = this.config;
      const directory = `/${workspaceId}/${lakehouseId}/Files/bronze`;
      const basePath = `${directory}/drill-report-extraction-${docId}`;
      // Private, in-memory operator context only; never log or return these paths.
      Object.assign(publication, {
        stagingPath: `${basePath}.pending`, destinationPath: `${basePath}.json`,
        byteLength: bytes.length, phase: 'prepared',
      });
      const request = async (path, method, query, expected, body, extraHeaders = {}) => {
        controller.signal.throwIfAborted();
        writeStarted = true;
        const response = await this.fetch(`https://onelake.dfs.fabric.microsoft.com${path}${query ? `?${query}` : ''}`, {
          method, redirect: 'error', signal: controller.signal, body,
          headers: {
            Authorization: `Bearer ${token.token}`, 'x-ms-version': storageVersion,
            'x-ms-date': new Date().toUTCString(), 'Content-Length': String(body?.length ?? 0),
            ...extraHeaders,
          },
        });
        // Never consume/log an upstream response body, including error documents.
        await response.body?.cancel();
        controller.signal.throwIfAborted();
        if (!(Array.isArray(expected) ? expected.includes(response.status) : response.status === expected)) throw failure();
        return response;
      };
      // OneLake permits folders within Files. Establish the rename parent explicitly;
      // conditional creation must not overwrite an existing folder or a conflicting file.
      publication.phase = 'ensure_bronze';
      const created = await request(directory, 'PUT', 'resource=directory', [201, 409, 412], undefined,
        { 'If-None-Match': '*' });
      if (created.status !== 201) {
        const code = created.headers.get('x-ms-error-code');
        if (!((created.status === 409 && code === 'PathAlreadyExists')
          || (created.status === 412 && code === 'ConditionNotMet'))) throw failure();
        const existing = await request(directory, 'HEAD', 'action=getStatus', 200);
        if (existing.headers.get('x-ms-resource-type') !== 'directory') throw failure();
      }
      publication.phase = 'create_pending';
      await request(publication.stagingPath, 'PUT', 'resource=file', 201, undefined,
        { 'If-None-Match': '*', 'x-ms-content-type': 'application/json' });
      publication.phase = 'append_pending';
      await request(publication.stagingPath, 'PATCH', 'action=append&position=0', 202, bytes,
        { 'Content-Type': 'application/octet-stream' });
      publication.phase = 'flush_pending';
      await request(publication.stagingPath, 'PATCH', `action=flush&position=${bytes.length}&close=true`, 200);
      // DFS Path Create rename is a namespace move, not copy/delete. OneLake documents
      // ADLS API parity for files within Files. Only a fully flushed source is published.
      // https://learn.microsoft.com/en-us/rest/api/storageservices/datalakestoragegen2/path/create
      // https://learn.microsoft.com/en-us/fabric/onelake/onelake-api-parity
      publication.phase = 'publish_pending';
      await request(publication.destinationPath, 'PUT', 'mode=posix', 201, undefined, {
        'If-None-Match': '*', 'x-ms-rename-source': publication.stagingPath,
      });
      controller.signal.throwIfAborted();
      publication.phase = 'published';
    };
    try {
      await Promise.race([write(), timeout]);
    } catch {
      controller.abort();
      throw failure();
    } finally {
      clearTimeout(timer);
    }
  }
}
