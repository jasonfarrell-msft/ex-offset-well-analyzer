import { AnnotationMode, getDocument, PDFWorker, VerbosityLevel } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import rendererUrl from 'pdfjs-dist/build/pdf.renderer.min.mjs?url';
import { GlobalWorkerOptions } from 'pdfjs-dist';

export { AnnotationMode };

export function loadLocalPdf(bytes) {
  let port;
  let renderer;
  let worker;
  let task;
  try {
    port = new Worker(workerUrl, { type: 'module' });
    renderer = new Worker(rendererUrl, { type: 'module' });
    worker = new PDFWorker({ port, verbosity: VerbosityLevel.ERRORS });
    GlobalWorkerOptions.rendererPorts = [renderer];
    task = getDocument({
      data: bytes, worker, verbosity: VerbosityLevel.ERRORS,
      cMapUrl: '/pdf-assets/cmaps/', standardFontDataUrl: '/pdf-assets/standard_fonts/',
      wasmUrl: '/pdf-assets/wasm/', iccUrl: '/pdf-assets/iccs/',
      useWasm: false, useWorkerFetch: true, stopAtErrors: true,
      enableXfa: false, maxImageSize: 8_000_000, canvasMaxAreaInBytes: 32_000_000,
    });
  } catch (error) {
    port?.terminate();
    renderer?.terminate();
    worker?.destroy();
    throw error;
  } finally {
    GlobalWorkerOptions.rendererPorts = [];
  }
  let destroyed = false;
  return {
    promise: task.promise,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      const stop = () => { port.terminate(); renderer.terminate(); worker.destroy(); };
      // Allow normal disposal, but do not depend on a busy worker responding.
      const timer = setTimeout(stop, 1000);
      void task.destroy().then(() => { clearTimeout(timer); stop(); }, () => {
        clearTimeout(timer);
        stop();
        console.error('pdf_preview_cleanup_failed');
      });
    },
  };
}
