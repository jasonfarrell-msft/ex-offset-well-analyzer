import { Worker } from 'node:worker_threads';
import { AppError } from './errors.mjs';

export const PDF_VALIDATION_TIMEOUT_MS = 15_000;
export const PDF_TOTAL_TIMEOUT_MS = 25_000;
export const PDF_MAX_VALIDATIONS_PER_WORKER = 25;
export const PDF_HEAP_RECYCLE_BYTES = 32 * 1024 * 1024;
const MAX_QUEUED_VALIDATIONS = 12;
const DEFAULT_RESOURCE_LIMITS = Object.freeze({
  maxOldGenerationSizeMb: 64,
  maxYoungGenerationSizeMb: 16,
  stackSizeMb: 4,
});
const DEFAULT_WORKER_URL = new URL('./pdf-worker.mjs', import.meta.url);

const unavailableError = () => new AppError(503, 'pdf_validator_unavailable', 'PDF validation is temporarily unavailable. Please try again later.');
const timeoutError = () => new AppError(503, 'pdf_validation_timeout', 'PDF validation timed out. The service may be busy; please try again later.');
const invalidError = () => new AppError(400, 'invalid_pdf', 'The PDF is invalid, encrypted, or too complex to validate safely.');
const oomError = () => new AppError(422, 'pdf_complexity_limit', 'The PDF is too complex to validate within the safety limit. Try a simpler PDF.');

function hasPdfHeader(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 5) return false;
  return Buffer.from(bytes.buffer, bytes.byteOffset, 5).toString('ascii') === '%PDF-';
}

export function createPdfValidator({
  workerUrl = DEFAULT_WORKER_URL,
  executionTimeoutMs = PDF_VALIDATION_TIMEOUT_MS,
  totalTimeoutMs = PDF_TOTAL_TIMEOUT_MS,
  maxValidationsPerWorker = PDF_MAX_VALIDATIONS_PER_WORKER,
  heapRecycleBytes = PDF_HEAP_RECYCLE_BYTES,
  resourceLimits = DEFAULT_RESOURCE_LIMITS,
  maxQueue = MAX_QUEUED_VALIDATIONS,
} = {}) {
  let currentWorker = null;
  let workerValidations = 0;
  let recycling = null;
  let active = null;
  let closed = false;
  let nextId = 1;
  const queue = [];

  function recycleWorker(worker = currentWorker) {
    if (!worker) return;
    if (worker === currentWorker) {
      currentWorker = null;
      workerValidations = 0;
    }
    worker.removeAllListeners();
    // Attach a no-op error listener so late errors during termination never crash the host.
    worker.on('error', () => {});
    const pending = worker.terminate().catch(() => {});
    recycling = pending.finally(() => {
      if (recycling === pending) recycling = null;
    });
  }

  function settleActive(error, pages, { recycle = false } = {}) {
    const job = active;
    if (!job) return;
    active = null;
    clearTimeout(job.execTimer);
    if (recycle) recycleWorker();
    else if (currentWorker && queue.length === 0) currentWorker.unref();
    if (error) job.reject(error);
    else job.resolve(pages);
    void drain();
  }

  function ensureWorker() {
    if (currentWorker) return currentWorker;
    const worker = new Worker(workerUrl, {
      resourceLimits,
      stdout: true,
      stderr: true,
    });
    worker.stdout.resume();
    worker.stderr.resume();
    worker.unref();
    currentWorker = worker;
    workerValidations = 0;

    worker.on('error', error => {
      if (worker !== currentWorker) return;
      const err = error?.code === 'ERR_WORKER_OUT_OF_MEMORY' ? oomError() : unavailableError();
      if (active) {
        settleActive(err, null, { recycle: true });
      } else {
        recycleWorker(worker);
      }
    });

    worker.on('messageerror', () => {
      if (worker !== currentWorker) return;
      if (active) settleActive(unavailableError(), null, { recycle: true });
      else recycleWorker(worker);
    });

    worker.on('exit', () => {
      if (worker !== currentWorker) return;
      currentWorker = null;
      workerValidations = 0;
      if (active) {
        settleActive(unavailableError(), null, { recycle: false });
      }
    });

    worker.on('message', message => {
      if (worker !== currentWorker) return;
      if (!active || !message || message.id !== active.id) {
        if (active) settleActive(unavailableError(), null, { recycle: true });
        else recycleWorker(worker);
        return;
      }
      if (message.invalid === true || (Number.isInteger(message.pages) && message.pages < 1)) {
        settleActive(invalidError(), null, { recycle: true });
      } else if (!Number.isInteger(message.pages) || message.pages < 1) {
        settleActive(unavailableError(), null, { recycle: true });
      } else if (message.pages > active.maxPages) {
        settleActive(new AppError(413, 'page_limit', `PDFs may contain at most ${active.maxPages} pages.`), null, { recycle: true });
      } else {
        workerValidations += 1;
        // Proactively recycle before pdf-lib's internal PDFName/PDFRef caches accumulate toward the 64 MiB worker heap cap.
        const heapOverBudget = typeof message.heapUsed !== 'number'
          || !Number.isFinite(message.heapUsed)
          || message.heapUsed > heapRecycleBytes;
        const shouldRecycle = workerValidations >= maxValidationsPerWorker || heapOverBudget;
        settleActive(null, message.pages, { recycle: shouldRecycle });
      }
    });

    return worker;
  }

  async function drain() {
    if (active || closed) return;
    if (recycling) {
      await recycling;
      if (active || closed) return;
    }
    while (queue.length > 0) {
      const next = queue.shift();
      if (next.cancelled) continue;
      clearTimeout(next.queueTimer);
      const remainingTotalMs = next.deadline - Date.now();
      const effectiveExecMs = Math.min(executionTimeoutMs, remainingTotalMs);
      if (effectiveExecMs <= 0) {
        next.reject(timeoutError());
        continue;
      }
      active = next;
      let worker;
      try {
        worker = ensureWorker();
        worker.ref();
      } catch {
        settleActive(unavailableError(), null, { recycle: true });
        return;
      }
      next.execTimer = setTimeout(() => {
        settleActive(timeoutError(), null, { recycle: true });
      }, effectiveExecMs);
      try {
        worker.postMessage({ id: next.id, bytes: next.bytes });
      } catch {
        settleActive(unavailableError(), null, { recycle: true });
      }
      return;
    }
    if (currentWorker) currentWorker.unref();
  }

  function validate(bytes, maxPages) {
    if (!hasPdfHeader(bytes)) {
      return Promise.reject(new AppError(400, 'invalid_pdf', 'Choose a valid, unencrypted PDF document.'));
    }
    if (closed || (active !== null && queue.length >= maxQueue)) {
      return Promise.reject(unavailableError());
    }
    return new Promise((resolve, reject) => {
      const entry = {
        id: nextId++,
        bytes,
        maxPages,
        deadline: Date.now() + Math.max(executionTimeoutMs, totalTimeoutMs),
        resolve,
        reject,
        cancelled: false,
        queueTimer: null,
        execTimer: null,
      };
      entry.queueTimer = setTimeout(() => {
        if (entry === active || entry.cancelled) return;
        entry.cancelled = true;
        const idx = queue.indexOf(entry);
        if (idx >= 0) queue.splice(idx, 1);
        reject(timeoutError());
      }, Math.max(1, totalTimeoutMs));
      queue.push(entry);
      void drain();
    });
  }

  function warmUp() {
    if (closed) return;
    try {
      const worker = ensureWorker();
      if (!active) worker.unref();
    } catch {
      // Lazy spawn on first request will report unavailability cleanly if worker bootstrap fails.
    }
  }

  function shutdown({ permanent = false } = {}) {
    if (permanent) closed = true;
    while (queue.length > 0) {
      const item = queue.shift();
      item.cancelled = true;
      clearTimeout(item.queueTimer);
      item.reject(unavailableError());
    }
    if (active) {
      settleActive(unavailableError(), null, { recycle: true });
    } else {
      recycleWorker();
    }
  }

  return {
    validate,
    warmUp,
    shutdown,
    hasWarmWorker: () => currentWorker !== null,
  };
}

const defaultValidator = createPdfValidator();

export function validatePdf(bytes, maxPages) {
  return defaultValidator.validate(bytes, maxPages);
}

export function warmPdfValidator() {
  defaultValidator.warmUp();
}

export function shutdownPdfValidator(options) {
  defaultValidator.shutdown(options);
}
