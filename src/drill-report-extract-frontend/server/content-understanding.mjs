import { setTimeout as sleep } from 'node:timers/promises';
import { AppError, logError } from './errors.mjs';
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

export function validateOperationLocation(location, config, expectedApiVersion = config.apiVersion) {
  let url;
  try { url = new URL(location); }
  catch { throw new AppError(502, 'invalid_operation', 'The analyzer returned an invalid polling address.', { uncertain: true }); }
  if (url.origin !== config.endpoint || url.protocol !== 'https:' || url.username || url.password
      || url.hash || !/^\/contentunderstanding\/analyzerResults\/[a-zA-Z0-9_-]{1,128}$/.test(url.pathname)
      || url.searchParams.get('api-version') !== expectedApiVersion
      || [...url.searchParams].length !== 1) {
    throw new AppError(502, 'invalid_operation', 'The analyzer returned an unexpected polling address.', { uncertain: true });
  }
  return url.href;
}

export class ContentUnderstanding {
  constructor(config, credential, {
    fetchImpl = fetch, delay = sleep, now = Date.now,
    analyzerId = config.analyzerId, apiVersion = config.apiVersion,
  } = {}) {
    this.config = config;
    this.credential = credential;
    this.fetch = fetchImpl;
    this.delay = delay;
    this.now = now;
    this.analyzerId = analyzerId;
    this.apiVersion = apiVersion;
    this.useAllowInputTruncation = apiVersion !== '2025-11-01';
  }

  async request(url, options = {}, timeoutMs = 30_000) {
    const signal = AbortSignal.timeout(Math.max(1, Math.min(30_000, Math.ceil(timeoutMs))));
    const token = await this.credential.getToken(scope, { abortSignal: signal });
    if (!token?.token) throw new AppError(503, 'identity_unavailable', 'The backend identity is unavailable.');
    return this.fetch(url, {
      ...options, signal, redirect: 'error',
      headers: { ...options.headers, Authorization: `Bearer ${token.token}` },
    });
  }

  async verify() {
    const c = this.config;
    const response = await this.request(`${c.endpoint}/contentunderstanding/analyzers/${this.analyzerId}?api-version=${this.apiVersion}`);
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new AppError(503, 'analyzer_access', 'The backend cannot read the configured analyzer.');
    }
    const body = await readBoundedJson(response);
    if (String(body.status).toLowerCase() !== 'ready') {
      throw new AppError(503, 'analyzer_not_ready', 'The configured analyzer is not ready.');
    }
  }

  async analyze(bytes, { timeoutMs = this.config.analysisTimeoutMs } = {}) {
    const c = this.config;
    const deadline = this.now() + timeoutMs;
    let accepted = false;
    let operation;
    try {
      // The billable POST is never retried, even when acceptance is uncertain.
      accepted = true;
      const truncationParam = this.useAllowInputTruncation ? '&allowInputTruncation=false' : '';
      const response = await this.request(
        `${c.endpoint}/contentunderstanding/analyzers/${this.analyzerId}:analyzeBinary?api-version=${this.apiVersion}${truncationParam}`,
        { method: 'POST', headers: { 'Content-Type': 'application/pdf' }, body: bytes },
        Math.max(1, deadline - this.now()),
      );
      if (response.status !== 202) {
        await response.body?.cancel();
        // Only an explicit 4xx confirms rejection; other unexpected statuses may have accepted work.
        accepted = response.status < 400 || response.status >= 500;
        throw new AppError(502, 'analysis_rejected', 'The analyzer could not accept this report. Contact the operator.', { uncertain: accepted });
      }
      operation = validateOperationLocation(response.headers.get('operation-location'), c, this.apiVersion);
      await response.body?.cancel();
    } catch (error) {
      if (error instanceof AppError) {
        if (accepted) error.uncertain = true;
        if (operation) error.operation = operation;
        throw error;
      }
      const failure = new AppError(502, 'upstream_unavailable', 'The analysis service could not be reached. Do not automatically retry; contact the operator.', { uncertain: accepted });
      if (operation) failure.operation = operation;
      throw failure;
    }
    return this.poll(operation, Math.max(1, deadline - this.now()), 3000);
  }

  async reconcile(operation) {
    return this.poll(validateOperationLocation(operation, this.config, this.apiVersion), this.config.recoveryTimeoutMs, this.config.recoveryPollMs);
  }

  async poll(operation, timeoutMs, intervalMs) {
    const deadline = this.now() + timeoutMs;
    let waitMs = intervalMs;
    let resolved = false;
    try {
      while (this.now() < deadline) {
        await this.delay(Math.min(waitMs, deadline - this.now()));
        if (this.now() >= deadline) break;
        let poll;
        let body;
        try {
          poll = await this.request(operation, {}, deadline - this.now());
        } catch {
          logError('analysis_poll_retry', new AppError(502, 'poll_transport', 'Status check temporarily unavailable.'));
          waitMs = 30_000;
          continue;
        }
        try {
          if ([408, 429, 500, 502, 503, 504].includes(poll.status)) {
            waitMs = retryDelay(poll.headers.get('retry-after'), this.now(), intervalMs);
            await poll.body?.cancel();
            logError('analysis_poll_retry', new AppError(502, 'poll_transient', 'Status check temporarily unavailable.'));
            continue;
          }
          if (poll.status !== 200) {
            await poll.body?.cancel();
            throw new AppError(502, 'poll_failed', 'The analysis status could not be retrieved.');
          }
          body = await readBoundedJson(poll);
        } catch (error) {
          if (!(error instanceof TypeError) && !['TimeoutError', 'AbortError'].includes(error.name)
              && !(error instanceof AppError && error.code === 'identity_unavailable')) throw error;
          logError('analysis_poll_retry', new AppError(502, 'poll_transport', 'Status check temporarily unavailable.'));
          waitMs = 30_000;
          continue;
        }
        const status = String(body.status).toLowerCase();
        if (status === 'succeeded') {
          resolved = true;
          if (!body.result || typeof body.result !== 'object' || Array.isArray(body.result)) {
            throw new AppError(502, 'invalid_response', 'The analyzer returned an invalid result.');
          }
          return { extracted: extractTables(body.result), rawResult: body.result };
        }
        if (status === 'failed' || status === 'canceled') {
          resolved = true;
          throw new AppError(502, 'analysis_failed', 'The analyzer could not extract this report. Try a clearer, supported PDF.');
        }
        if (!['running', 'notstarted'].includes(status)) {
          throw new AppError(502, 'unknown_status', 'The analyzer returned an unexpected operation status.');
        }
        waitMs = retryDelay(poll.headers.get('retry-after'), this.now(), intervalMs);
      }
      throw new AppError(504, 'analysis_timeout', 'Analysis is taking longer than expected. Uploads remain paused while the existing operation is checked. Do not resubmit it.');
    } catch (error) {
      const failure = error instanceof AppError ? error
        : new AppError(502, 'upstream_unavailable', 'The analysis status is unavailable. Do not resubmit this report.');
      failure.uncertain = !resolved;
      // Private server-only recovery context; publicError/logError never serialize it.
      if (!resolved) failure.operation = operation;
      throw failure;
    }
  }
}

function retryDelay(value, now, minimum) {
  if (!value) return minimum;
  const seconds = Number(value);
  const milliseconds = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - now;
  return Number.isFinite(milliseconds) ? Math.max(minimum, milliseconds) : minimum;
}
