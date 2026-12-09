import { parentPort, workerData } from 'node:worker_threads';
import { PDFDocument } from 'pdf-lib';

try {
  const document = await PDFDocument.load(workerData, {
    ignoreEncryption: false,
    throwOnInvalidObject: true,
    updateMetadata: false,
  });
  parentPort.postMessage({ pages: document.getPageCount() });
} catch {
  parentPort.postMessage({ invalid: true });
}
