import { parentPort } from 'node:worker_threads';
import { PDFDocument } from 'pdf-lib';

if (!parentPort) {
  throw new Error('pdf-worker must run inside a Worker thread.');
}

parentPort.on('message', async message => {
  const id = message?.id;
  try {
    const bytes = message?.bytes;
    if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
      parentPort.postMessage({ id, invalid: true });
      return;
    }
    const document = await PDFDocument.load(bytes, {
      ignoreEncryption: false,
      throwOnInvalidObject: true,
      updateMetadata: false,
    });
    parentPort.postMessage({
      id,
      pages: document.getPageCount(),
      heapUsed: process.memoryUsage().heapUsed,
    });
  } catch {
    parentPort.postMessage({ id, invalid: true });
  }
});
