import { setTimeout as sleep } from 'node:timers/promises';
import { AppError } from './errors.mjs';
import { extractTables } from './results.mjs';

const scope = 'https://cognitiveservices.azure.com/.default';

export async function readBoundedJson(response, maxBytes = 2 * 1024 * 1024) {
  if (!response.body) throw new AppError(502, 'invalid_response', 'The analyzer returned an empty response.');
  const chunks = [];
  let bytes = 0;
  const reader = response.body.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new AppError(502, 'result_too_large', 'The analyzer result exceeds the safe display limit.');
      chunks.push(Buffer.from(value));
    }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { throw new AppError(502, 'invalid_response', 'The analyzer returned invalid JSON.'); }
  } finally {
    await reader.cancel();
  }
}

export function validateOperationLocation(location, config) {
  let url;
  try { url = new URL(location); }
  catch { throw new AppError(502, 'invalid_operation', 'The analyzer returned an invalid polling address.', { uncertain: true }); }
  if (url.origin !== config.endpoint || url.protocol !== 'https:' || url.username || url.password
      || url.hash || !/^\/contentunderstanding\/analyzerResults\/[a-zA-Z0-9_-]{1,128}$/.test(url.pathname)
      || url.searchParams.get('api-version') !== config.apiVersion
      || [...url.searchParams].length !== 1) {
    throw new AppError(502, 'invalid_operation', 'The analyzer returned an unexpected polling address.', { uncertain: true });
  }
  return url.href;
}

export class ContentUnderstanding {
  constructor(config, credential, { fetchImpl = fetch, delay = sleep, now = Date.now } = {}) {
    this.config = config;
    this.credential = credential;
    this.fetch = fetchImpl;
    this.delay = delay;
    this.now = now;
  }

  async request(url, options = {}) {
    const signal = AbortSignal.timeout(30_000);
    const token = await this.credential.getToken(scope, { abortSignal: signal });
    if (!token?.token) throw new AppError(503, 'identity_unavailable', 'The backend identity is unavailable.');
    return this.fetch(url, {
      ...options, signal, redirect: 'error',
      headers: { ...options.headers, Authorization: `Bearer ${token.token}` },
    });
  }

  async verify() {
    const c = this.config;
    const response = await this.request(`${c.endpoint}/contentunderstanding/analyzers/${c.analyzerId}?api-version=${c.apiVersion}`);
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new AppError(503, 'analyzer_access', 'The backend cannot read the configured analyzer.');
    }
    const body = await readBoundedJson(response);
    if (String(body.status).toLowerCase() !== 'ready') {
      throw new AppError(503, 'analyzer_not_ready', 'The configured analyzer is not ready.');
    }
  }

  async analyze(bytes) {
    const c = this.config;
    let accepted = false;
    try {
      // The billable POST is never retried, even when acceptance is uncertain.
      accepted = true;
      const response = await this.request(
        `${c.endpoint}/contentunderstanding/analyzers/${c.analyzerId}:analyzeBinary?api-version=${c.apiVersion}&allowInputTruncation=false`,
        { method: 'POST', headers: { 'Content-Type': 'application/pdf' }, body: bytes },
      );
      if (response.status !== 202) {
        await response.body?.cancel();
        accepted = response.status >= 500;
        throw new AppError(502, 'analysis_rejected', 'The analyzer could not accept this report. Contact the operator.', { uncertain: accepted });
      }
      const operation = validateOperationLocation(response.headers.get('operation-location'), c);
      let waitMs = 3000;
      await response.body?.cancel();
      const deadline = this.now() + c.analysisTimeoutMs;
      for (let attempt = 0; attempt < 100 && this.now() < deadline; attempt += 1) {
        await this.delay(waitMs);
        const poll = await this.request(operation);
        if (poll.status === 429 || poll.status === 503) {
          waitMs = retryDelay(poll.headers.get('retry-after'));
          await poll.body?.cancel();
          continue;
        }
        if (poll.status !== 200) {
          await poll.body?.cancel();
          throw new AppError(502, 'poll_failed', 'The analysis status could not be retrieved.', { uncertain: true });
        }
        const body = await readBoundedJson(poll);
        const status = String(body.status).toLowerCase();
        if (status === 'succeeded') {
          accepted = false;
          return extractTables(body.result);
        }
        if (status === 'failed' || status === 'canceled') {
          accepted = false;
          throw new AppError(502, 'analysis_failed', 'The analyzer could not extract this report. Try a clearer, supported PDF.');
        }
        if (!['running', 'notstarted'].includes(status)) {
          throw new AppError(502, 'unknown_status', 'The analyzer returned an unexpected operation status.', { uncertain: true });
        }
        waitMs = retryDelay(poll.headers.get('retry-after'));
      }
      throw new AppError(504, 'analysis_timeout', 'Analysis exceeded five minutes. Its upstream status is uncertain; uploads are paused.', { uncertain: true });
    } catch (error) {
      if (error instanceof AppError) {
        if (accepted) error.uncertain = true;
        throw error;
      }
      throw new AppError(502, 'upstream_unavailable', 'The analysis service could not be reached. Do not automatically retry; contact the operator.', { uncertain: accepted });
    }
  }
}

function retryDelay(value) {
  if (!value) return 3000;
  const seconds = Number(value);
  const milliseconds = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(milliseconds) ? Math.min(30_000, Math.max(3000, milliseconds)) : 3000;
}
