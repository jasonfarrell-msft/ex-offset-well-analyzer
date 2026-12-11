import express from 'express';
import helmet from 'helmet';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { AdmissionGate, BoundaryGate } from './limits.mjs';
import { validatePdf } from './pdf.mjs';
import { AppError, publicError, logError } from './errors.mjs';
import { PROCESS_MAX_BYTES } from './fabric.mjs';
import { createBronzeEnvelope, createProcessingGate, readProcessBody, requireMatchingResult, sanitizeSourceFileName, sanitizeBundleLineage, validateProcessData } from './processing.mjs';
import { readBoundaryBody, validateBoundaryRequest } from './boundary-detection.mjs';
import { assessDrillHistory } from './drill-history.mjs';

export function createApp({ config, analyzer, kocAnalyzer = null, classifier = null, readiness, processor = null, boundaryDetector = null, now = Date.now, validate = validatePdf }) {
  const app = express();
  const gate = new AdmissionGate(config, now);
  const boundaryGate = new BoundaryGate(config, now);
  const jobs = new Map();
  const processingGate = createProcessingGate(config, now);
  const processingEnabled = () => config.enabled && Boolean(processor) && !processingGate.paused;
  const isSupportedRoute = classification => Boolean(
    classification && classification.structureVerified === true
    && ((classification.documentType === 'PTTEP' && classification.route === 'extract_pttep')
      || (classification.documentType === 'KOC' && classification.route === 'extract_koc')),
  );
  const recordClassification = (job, classification) => {
    job.classification = classification;
    job.metadata.classifiedAt = new Date(now()).toISOString();
    job.metadata.documentType = classification.documentType;
    job.metadata.classificationRoute = classification.route;
    job.metadata.classifierAnalyzerId = classification.classifierAnalyzerId;
    job.metadata.classifierApiVersion = classification.classifierApiVersion;
    job.metadata.classifierProjectName = classification.classifierProjectName;
  };
  const completeDeclinedClassification = (job, classification) => {
    recordClassification(job, classification);
    job.result = null;
    job.rawResult = null;
    job.drillHistory = null;
    job.stage = 'completed';
    job.status = 'succeeded';
  };
  const completeAnalysis = (job, analysis) => {
    job.result = analysis.extracted;
    job.rawResult = analysis.rawResult;
    job.metadata.analyzedAt = new Date(now()).toISOString();
    const documentType = job.classification?.documentType === 'KOC' ? 'KOC' : 'PTTEP';
    job.drillHistory = assessDrillHistory(analysis.rawResult, analysis.extracted, job.metadata.pageCount, { documentType });
    job.stage = 'completed';
    job.status = 'succeeded';
  };
  let recoveringCount = 0;
  const uploadState = () => !config.enabled ? 'disabled' : !readiness.ready ? 'unavailable'
    : gate.paused ? recoveringCount > 0 ? 'recovering' : 'paused' : gate.busy ? 'busy' : 'ready';
  const scheduleRetention = id => setTimeout(() => jobs.delete(id), config.retentionMs).unref();
  const handlePipelineError = (job, pages, error) => {
    const uncertain = error instanceof AppError ? error.uncertain : true;
    gate.release({ uncertain });
    const stage = error?.stage === 'classify' ? 'classify' : 'extract';
    const stage2Analyzer = job.extractorRoute === 'extract_koc' ? kocAnalyzer : analyzer;
    if (uncertain && error.operation && stage === 'classify' && typeof classifier?.reconcile === 'function') {
      recoveringCount += 1;
      job.status = 'recovering';
      logError('analysis_recovering', error);
      void Promise.resolve().then(() => classifier.reconcile(error.operation, pages)).then(classification => {
        if (!isSupportedRoute(classification)) {
          completeDeclinedClassification(job, classification);
          gate.resolveUncertainty();
          console.info(JSON.stringify({ event: 'analysis_recovered', status: 'succeeded' }));
        } else {
          // Recovery is strictly GET-only: never hold PDF bytes or launch a new paid Stage 2 POST during recovery.
          recordClassification(job, classification);
          job.status = 'failed';
          job.stage = 'completed';
          job.error = {
            code: 'classification_recovered_extract_skipped',
            message: `Classification finished late as ${classification.documentType}. Resubmit this report to run extraction.`,
          };
          gate.resolveUncertainty();
          console.info(JSON.stringify({ event: 'analysis_recovered', status: `classified_${classification.documentType.toLowerCase()}_resubmit` }));
        }
      }).catch(failure => {
        job.status = 'failed';
        job.stage = 'completed';
        job.error = publicError(failure);
        if (failure instanceof AppError && !failure.uncertain) {
          gate.resolveUncertainty();
          logError('analysis_recovered', failure);
        } else {
          job.error = { code: 'recovery_unresolved', message: 'The previous classification could not be resolved safely. Uploads remain paused; contact the operator. Do not resubmit this report.' };
          logError('analysis_recovery_failed', failure);
        }
      }).finally(() => { recoveringCount = Math.max(0, recoveringCount - 1); });
    } else if (uncertain && error.operation && stage === 'extract' && typeof stage2Analyzer?.reconcile === 'function') {
      recoveringCount += 1;
      job.status = 'recovering';
      logError('analysis_recovering', error);
      void Promise.resolve().then(() => stage2Analyzer.reconcile(error.operation)).then(analysis => {
        completeAnalysis(job, analysis);
        gate.resolveUncertainty();
        console.info(JSON.stringify({ event: 'analysis_recovered', status: 'succeeded' }));
      }).catch(failure => {
        job.status = 'failed';
        job.stage = 'completed';
        job.error = publicError(failure);
        if (failure instanceof AppError && !failure.uncertain) {
          gate.resolveUncertainty();
          logError('analysis_recovered', failure);
        } else {
          job.error = { code: 'recovery_unresolved', message: 'The previous analysis could not be resolved safely. Uploads remain paused; contact the operator. Do not resubmit this report.' };
          logError('analysis_recovery_failed', failure);
        }
      }).finally(() => { recoveringCount = Math.max(0, recoveringCount - 1); });
    } else {
      job.status = 'failed';
      job.stage = 'completed';
      job.error = publicError(error);
      logError('analysis_failed', error);
    }
  };
  // Isolated helper ensures upload bytes are never captured in retention timers or recovery closures.
  const startAnalysisPipeline = (job, pages, uploadBytes) => {
    let bytes = uploadBytes;
    const deadline = now() + config.analysisTimeoutMs;
    const minStage2Ms = Math.min(10_000, config.analysisTimeoutMs);
    void Promise.resolve().then(async () => {
      try {
        const classification = await classifier.classify(bytes, pages, { timeoutMs: Math.max(1, deadline - now()) });
        if (!isSupportedRoute(classification)) {
          completeDeclinedClassification(job, classification);
          return;
        }
        recordClassification(job, classification);
        const isKoc = classification.route === 'extract_koc';
        const targetAnalyzer = isKoc ? kocAnalyzer : analyzer;
        if (!targetAnalyzer) {
          throw new AppError(503, isKoc ? 'koc_analyzer_unavailable' : 'analyzer_unavailable',
            `The ${classification.documentType} extraction analyzer is unavailable. Contact the operator.`, { uncertain: false });
        }
        const remainingMs = deadline - now();
        if (remainingMs < minStage2Ms) {
          throw new AppError(504, 'stage2_budget_exhausted', `Classification finished with insufficient time remaining for ${classification.documentType} extraction. Resubmit this report.`, { uncertain: false });
        }
        // Account for Stage 2 extraction pages against the same bounded shared quota before calling the extractor.
        gate.reserveAdditionalPages(pages);
        job.extractorRoute = classification.route;
        job.metadata.analyzerId = isKoc ? config.kocAnalyzerId : config.analyzerId;
        job.metadata.apiVersion = isKoc ? config.kocApiVersion : config.apiVersion;
        job.stage = 'extracting';
        const stage2Bytes = bytes;
        bytes = null;
        const analysis = await targetAnalyzer.analyze(stage2Bytes, { timeoutMs: remainingMs });
        completeAnalysis(job, analysis);
      } finally {
        bytes = null;
      }
    }).then(() => {
      gate.release();
    }).catch(error => {
      handlePipelineError(job, pages, error);
    });
  };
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
    processingEnabled: processingEnabled(), boundaryEnabled: Boolean(boundaryDetector),
    analysisConcurrency: config.analysisConcurrency, maxJobs: config.maxJobs,
    retentionMs: config.retentionMs, maxReports: config.boundaryMaxReports,
  }));
  app.post('/api/detect-boundaries', async (req, res, next) => {
    let acquired = false;
    try {
      if (req.headers.origin !== config.publicOrigin || req.headers['x-drill-upload'] !== '1') {
        throw new AppError(403, 'origin_rejected', 'Boundary detection from this application only.');
      }
      if (!boundaryDetector) throw new AppError(503, 'boundary_unavailable', 'Boundary detection is unavailable. Contact the operator.');
      boundaryGate.acquire();
      acquired = true;
      if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '') || req.headers['content-encoding']) {
        throw new AppError(415, 'unsupported_type', 'Submit uncompressed JSON.');
      }
      const length = req.headers['content-length'];
      if (length && (!/^\d+$/.test(length) || Number(length) > config.boundaryMaxBytes)) {
        throw new AppError(413, 'boundary_limit', 'Boundary detection data exceeds the safe request limit.');
      }
      const bytes = await readBoundaryBody(req, config.boundaryMaxBytes);
      let payload;
      try { payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
      catch { throw new AppError(400, 'invalid_boundary_request', 'Submit bounded page-header data for every PDF page.'); }
      payload = validateBoundaryRequest(payload, config);
      const result = await boundaryDetector.detect(payload);
      res.status(200).json(result);
    } catch (error) {
      next(error);
    } finally {
      if (acquired) boundaryGate.release();
    }
  });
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
      const { analysisId, data, allowNeedsReviewOverride = false, overrideNote = null } = validateProcessData(await readProcessBody(req));
      job = jobs.get(analysisId);
      if (!job || now() - job.createdAt > config.retentionMs) {
        jobs.delete(analysisId);
        throw new AppError(404, 'not_found', 'Result not found or expired.');
      }
      if (job.status !== 'succeeded') throw new AppError(409, 'analysis_incomplete', 'The analysis has not succeeded.');
      if (!isSupportedRoute(job.classification)) {
        throw new AppError(422, 'report_type_not_supported', 'Only verified PTTEP or KOC drilling reports can be processed to Fabric.');
      }
      requireMatchingResult(data, job.result);
      if (job.processing === 'succeeded') return res.status(200).json({ status: 'succeeded' });
      if (job.processing) throw new AppError(409, 'processing_conflict', 'Processing was already attempted. Do not retry; contact the operator.');
      const dh = job.drillHistory;
      const naturallyEligible = dh?.fabricEligible === true;
      const overridableHold = Boolean(
        dh && (dh.status === 'needs_review' || (dh.status === 'drilling_evidence' && dh.fabricEligible === false)),
      );
      let override = null;
      if (!naturallyEligible) {
        if (!allowNeedsReviewOverride || !overridableHold) {
          throw new AppError(422, 'report_not_eligible', 'This report is not eligible for Fabric publication.');
        }
        override = {
          originalEligibilityStatus: dh.status,
          originalEligibilityReasons: Array.isArray(dh.reasonCodes) ? [...dh.reasonCodes] : [],
          overrideNote,
        };
      }
      const envelope = createBronzeEnvelope(job, sentAt, override);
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
      if (!classifier) throw new AppError(503, 'classifier_unavailable', 'Document classification is unavailable. Contact the operator.');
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
      if (res.destroyed || req.socket?.destroyed) {
        throw new AppError(400, 'upload_aborted', 'The upload was interrupted.');
      }
      gate.reserve(pages);
      const lineage = sanitizeBundleLineage(req.headers);
      const id = randomBytes(32).toString('base64url');
      const job = { createdAt: now(), status: 'running', stage: 'classifying', classification: null, metadata: {
        docId: randomUUID(),
        fileName: sanitizeSourceFileName(req.headers['x-drill-file-name']),
        contentType: 'application/pdf', fileSizeBytes: bytes.length,
        fileSha256: createHash('sha256').update(bytes).digest('hex'),
        pageCount: pages, uploadedBy: 'anonymous',
        analyzerId: config.analyzerId, apiVersion: config.apiVersion,
        ...(lineage ?? {}),
      } };
      jobs.set(id, job);
      scheduleRetention(id);
      background = true;
      startAnalysisPipeline(job, pages, bytes);
      res.status(202).set('Retry-After', '3').json({ id, status: job.status, stage: job.stage });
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
      res.set('Retry-After', '3').json({
        status: job.status,
        stage: job.stage,
        classification: job.classification,
        result: job.result,
        ...(job.status === 'succeeded' ? { drillHistory: job.drillHistory } : {}),
        error: job.error,
      });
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
