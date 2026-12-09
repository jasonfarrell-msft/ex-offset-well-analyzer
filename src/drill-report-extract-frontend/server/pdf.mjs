import { Worker } from 'node:worker_threads';
import { AppError } from './errors.mjs';

export async function validatePdf(bytes, maxPages) {
  if (bytes.subarray(0, 5).toString('ascii') !== '%PDF-') {
    throw new AppError(400, 'invalid_pdf', 'Choose a valid, unencrypted PDF document.');
  }
  return new Promise((resolve, reject) => {
    const unavailable = () => new AppError(503, 'pdf_validator_unavailable', 'PDF validation is temporarily unavailable. Please try again later.');
    let worker;
    try {
      worker = new Worker(new URL('./pdf-worker.mjs', import.meta.url), {
        workerData: bytes,
        resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
        stdout: true,
        stderr: true,
      });
    } catch {
      reject(unavailable());
      return;
    }
    worker.stdout.resume();
    worker.stderr.resume();
    let settled = false;
    const finish = (error, pages) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      if (error) reject(error);
      else resolve(pages);
    };
    const invalid = () => new AppError(400, 'invalid_pdf', 'The PDF is invalid, encrypted, or too complex to validate safely.');
    const timer = setTimeout(() => finish(new AppError(503, 'pdf_validation_timeout', 'PDF validation timed out. The service may be busy; please try again later.')), 5000);
    worker.once('error', error => finish(error.code === 'ERR_WORKER_OUT_OF_MEMORY'
      ? new AppError(422, 'pdf_complexity_limit', 'The PDF is too complex to validate within the safety limit. Try a simpler PDF.')
      : unavailable()));
    worker.once('exit', () => { if (!settled) finish(unavailable()); });
    worker.once('message', message => {
      if (message && (message.invalid === true || (Number.isInteger(message.pages) && message.pages < 1))) {
        finish(invalid());
      } else if (!message || !Number.isInteger(message.pages) || message.pages < 1) {
        finish(unavailable());
      } else if (message.pages > maxPages) {
        finish(new AppError(413, 'page_limit', `PDFs may contain at most ${maxPages} pages.`));
      } else {
        finish(null, message.pages);
      }
    });
  });
}
