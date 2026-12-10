import express from 'express';
import helmet from 'helmet';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { AdmissionGate } from './limits.mjs';
import { validatePdf } from './pdf.mjs';
import { AppError, publicError, logError } from './errors.mjs';
import { PROCESS_MAX_BYTES } from './fabric.mjs';
import { createBronzeEnvelope, createProcessingGate, readProcessBody, requireMatchingResult, sanitizeSourceFileName, validateProcessData } from './processing.mjs';

export function createApp({ config, analyzer, readiness, processor = null, now = Date.now, validate = validatePdf }) {
  const app = express();
  const gate = new AdmissionGate(config, now);
  const jobs = new Map();
  const processingGate = createProcessingGate(config, now);
  const processingEnabled = () => config.enabled && Boolean(processor) && !processingGate.paused;
  const completeAnalysis = (job, analysis) => {
    job.result = analysis.extracted;
    job.rawResult = analysis.rawResult;
    job.metadata.analyzedAt = new Date(now()).toISOString();
    job.status = 'succeeded';
  };
  let recovering = false;
  const uploadState = () => !config.enabled ? 'disabled' : !readiness.ready ? 'unavailable'
    : gate.paused ? recovering ? 'recovering' : 'paused' : gate.busy ? 'busy' : 'ready';
  app.disable('x-powered-by');
  app.set('trust proxy', false);
  app.use(helmet({
    contentSecurityPolicy: { directives: {
      'connect-src': ["'self'"], 'img-src': ["'self'", 'data:'], 'object-src': ["'none'"],
      'upgrade-insecure-requests': config.onAzure ? [] : null,
    } },
    referrerPolicy: { policy: 'no-referrer' },
  }));
  app.use('/api', (_req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'Pragma': 'no-cache' });
    next();
  });
  app.get('/api/health', (_req, res) => {
    res.status(readiness.ready ? 200 : 503).json({
      status: readiness.ready ? 'ok' : 'unavailable',
      analyzerAccess: readiness.ready ? 'verified' : 'unverified',
      authentication: config.authMode === 'managed-identity' ? 'system-assigned' : 'azure-cli',
      uploads: uploadState(),
    });
  });
  app.get('/api/config', (_req, res) => res.json({
    maxBytes: config.maxBytes, maxPages: config.maxPages,
    enabled: config.enabled && !gate.paused && readiness.ready,
    uploads: uploadState(), pollTimeoutMs: config.retentionMs - 30_000,
    processingEnabled: processingEnabled(),
  }));
  app.post('/api/process', async (req, res, next) => {
    let acquired = false;
    let job;
    let started = false;
    let uncertain = false;
    try {
      const sentAt = new Date(now()).toISOString();
      if (req.headers.origin !== config.publicOrigin || req.headers['x-drill-process'] !== '1') {
        throw new AppError(403, 'origin_rejected', 'Process from this application only.');
      }
      if (!processingEnabled()) throw new AppError(503, 'processing_unavailable', 'Processing is unavailable. Contact the operator.');
      processingGate.acquire();
      acquired = true;
      if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '') || req.headers['content-encoding']) {
        throw new AppError(415, 'unsupported_type', 'Submit uncompressed JSON.');
      }
      const length = req.headers['content-length'];
      if (length && (!/^\d+$/.test(length) || Number(length) > PROCESS_MAX_BYTES)) {
        throw new AppError(413, 'process_limit', 'Extracted data must be at most 2 MiB.');
      }
      const { analysisId, data } = validateProcessData(await readProcessBody(req));
      job = jobs.get(analysisId);
      if (!job || now() - job.createdAt > config.retentionMs) {
        jobs.delete(analysisId);
        throw new AppError(404, 'not_found', 'Result not found or expired.');
      }
      if (job.status !== 'succeeded') throw new AppError(409, 'analysis_incomplete', 'The analysis has not succeeded.');
      requireMatchingResult(data, job.result);
      if (job.processing === 'succeeded') return res.status(200).json({ status: 'succeeded' });
      if (job.processing) throw new AppError(409, 'processing_conflict', 'Processing was already attempted. Do not retry; contact the operator.');
      const envelope = createBronzeEnvelope(job, sentAt);
      processingGate.reserve(1);
      job.processing = 'running';
      started = true;
      // Retain private reconciliation context with the job, never in API output/logs.
      job.publication = {};
      await processor.process(envelope, job.publication);
      // Mutate only this retained object: never reinsert an expired capability.
      job.processing = 'succeeded';
      res.status(201).json({ status: 'succeeded' });
    } catch (error) {
      if (started) {
        uncertain = !(error instanceof AppError) || error.uncertain;
        job.processing = uncertain ? 'uncertain' : 'failed';
        // Do not trust an upstream exception's message, even if it is an AppError.
        next(new AppError(502, 'processing_failed', 'Processing could not be confirmed. Do not retry; contact the operator.', { uncertain }));
      } else if (error instanceof AppError && ['busy', 'rate_limited', 'usage_limit'].includes(error.code)) {
        next(new AppError(429, error.code, error.code === 'busy'
          ? 'Another processing request is in progress. Wait for its result.'
          : error.code === 'rate_limited' ? 'Too many processing attempts. Wait one minute.'
            : 'The shared processing allowance is exhausted. Try later or contact the operator.'));
      } else next(error);
    } finally {
      if (acquired) processingGate.release({ uncertain });
    }
  });
  app.post('/api/analyses', async (req, res, next) => {
    let acquired = false;
    let background = false;
    try {
      if (req.headers.origin !== config.publicOrigin || req.headers['x-drill-upload'] !== '1') {
        throw new AppError(403, 'origin_rejected', 'Upload from this application only.');
      }
      if (!readiness.ready) throw new AppError(503, 'not_ready', 'The analyzer is not ready. Contact the operator.');
      gate.acquire();
      acquired = true;
      for (const [id, job] of jobs) if (now() - job.createdAt > config.retentionMs) jobs.delete(id);
      if (jobs.size >= config.maxJobs) throw new AppError(429, 'result_capacity', 'The temporary result store is full. Try again in fifteen minutes.');
      if (req.headers['content-type'] !== 'application/pdf' || req.headers['content-encoding']) {
        throw new AppError(415, 'unsupported_type', 'Upload an uncompressed PDF document.');
      }
      const declaredLength = req.headers['content-length'];
      if (declaredLength && (!/^\d+$/.test(declaredLength) || Number(declaredLength) > config.maxBytes)) {
        throw new AppError(413, 'file_limit', 'PDFs must be at most 2 MiB.');
      }
      const bytes = await readUpload(req, config.maxBytes);
      const pages = await validate(bytes, config.maxPages);
      gate.reserve(pages);
      const id = randomBytes(32).toString('base64url');
      const job = { createdAt: now(), status: 'running', metadata: {
        docId: randomUUID(),
        fileName: sanitizeSourceFileName(req.headers['x-drill-file-name']),
        contentType: 'application/pdf', fileSizeBytes: bytes.length,
        fileSha256: createHash('sha256').update(bytes).digest('hex'),
        pageCount: pages, uploadedBy: 'anonymous',
        analyzerId: config.analyzerId, apiVersion: config.apiVersion,
      } };
      jobs.set(id, job);
      setTimeout(() => jobs.delete(id), config.retentionMs).unref();
      background = true;
      void Promise.resolve().then(() => analyzer.analyze(bytes)).then(analysis => {
        completeAnalysis(job, analysis);
        gate.release();
      }).catch(error => {
        const uncertain = error instanceof AppError ? error.uncertain : true;
        gate.release({ uncertain });
        if (uncertain && error.operation && typeof analyzer.reconcile === 'function') {
          recovering = true;
          job.status = 'recovering';
          logError('analysis_recovering', error);
          void Promise.resolve().then(() => analyzer.reconcile(error.operation)).then(analysis => {
            completeAnalysis(job, analysis);
            gate.resolveUncertainty();
            console.info(JSON.stringify({ event: 'analysis_recovered', status: 'succeeded' }));
          }).catch(failure => {
            job.status = 'failed';
            job.error = publicError(failure);
            if (failure instanceof AppError && !failure.uncertain) {
              gate.resolveUncertainty();
              logError('analysis_recovered', failure);
            } else {
              job.error = { code: 'recovery_unresolved', message: 'The previous analysis could not be resolved safely. Uploads remain paused; contact the operator. Do not resubmit this report.' };
              logError('analysis_recovery_failed', failure);
            }
          }).finally(() => { recovering = false; });
        } else {
          job.status = 'failed';
          job.error = publicError(error);
          logError('analysis_failed', error);
        }
      });
      res.status(202).set('Retry-After', '3').json({ id, status: job.status });
    } catch (error) {
      next(error);
    } finally {
      if (acquired && !background) gate.release();
    }
  });
  app.get('/api/analyses/:id', (req, res, next) => {
    try {
      if (!/^[A-Za-z0-9_-]{43}$/.test(req.params.id)) throw new AppError(404, 'not_found', 'Result not found or expired.');
      const job = jobs.get(req.params.id);
      if (!job || now() - job.createdAt > config.retentionMs) {
        jobs.delete(req.params.id);
        throw new AppError(404, 'not_found', 'Result not found or expired.');
      }
      res.set('Retry-After', '3').json({ status: job.status, result: job.result, error: job.error });
    } catch (error) { next(error); }
  });
  app.use('/api', (_req, _res, next) => next(new AppError(404, 'not_found', 'API route not found.')));
  const dist = fileURLToPath(new URL('../dist/', import.meta.url));
  app.use(express.static(dist, { index: 'index.html', dotfiles: 'deny', maxAge: 0 }));
  app.use((error, _req, res, _next) => {
    logError('request_failed', error);
    if (!res.headersSent) res.status(error instanceof AppError ? error.status : 500).json({ error: publicError(error) });
  });
  return app;
}

async function readUpload(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    const finish = error => {
      clearTimeout(timer);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('aborted', onAborted);
      req.off('error', onError);
      if (error) { req.resume(); reject(error); }
      else resolve(Buffer.concat(chunks));
    };
    const onData = chunk => {
      size += chunk.length;
      if (size > maxBytes) finish(new AppError(413, 'file_limit', 'PDFs must be at most 2 MiB.'));
      else chunks.push(chunk);
    };
    const onEnd = () => finish(size ? null : new AppError(400, 'empty_file', 'Choose a PDF document.'));
    const onAborted = () => finish(new AppError(400, 'upload_aborted', 'The upload was interrupted.'));
    const onError = () => finish(new AppError(400, 'upload_failed', 'The upload could not be read.'));
    const timer = setTimeout(() => finish(new AppError(408, 'upload_timeout', 'The upload took longer than 20 seconds.')), 20_000);
    req.on('data', onData);
    req.once('end', onEnd);
    req.once('aborted', onAborted);
    req.once('error', onError);
  });
}
