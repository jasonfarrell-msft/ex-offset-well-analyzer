import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { loadLocalPdf } from './pdf-loader.mjs';
import { getDocument, PDFWorker, GlobalWorkerOptions } from 'pdfjs-dist';

vi.mock('pdfjs-dist', () => ({
  AnnotationMode: { DISABLE: 0 }, VerbosityLevel: { ERRORS: 0 },
  getDocument: vi.fn(), PDFWorker: vi.fn(), GlobalWorkerOptions: {},
}));

let ports;
let worker;
let task;
beforeEach(() => {
  ports = [];
  vi.stubGlobal('Worker', class {
    constructor() { this.terminate = vi.fn(); ports.push(this); }
  });
  worker = { destroy: vi.fn() };
  task = { promise: Promise.resolve({}), destroy: vi.fn().mockResolvedValue() };
  vi.mocked(PDFWorker).mockImplementation(function () { return worker; });
  vi.mocked(getDocument).mockReturnValue(task);
});
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); vi.useRealTimers(); });

test('disposes already allocated workers when either subsequent constructor fails', () => {
  vi.stubGlobal('Worker', class {
    constructor() {
      if (ports.length === 1) throw new Error('Renderer startup failed');
      this.terminate = vi.fn();
      ports.push(this);
    }
  });
  expect(() => loadLocalPdf(new Uint8Array(1))).toThrow('Renderer startup failed');
  expect(ports[0].terminate).toHaveBeenCalledOnce();
  vi.stubGlobal('Worker', class {
    constructor() { this.terminate = vi.fn(); ports.push(this); }
  });
  vi.mocked(PDFWorker).mockImplementationOnce(function () { throw new Error('Parser startup failed'); });
  expect(() => loadLocalPdf(new Uint8Array(1))).toThrow('Parser startup failed');
  expect(ports[1].terminate).toHaveBeenCalledOnce();
  expect(ports[2].terminate).toHaveBeenCalledOnce();
  expect(GlobalWorkerOptions.rendererPorts).toEqual([]);
});

test('disposes both workers on document initialization failure and resets renderer port registration', () => {
  vi.mocked(getDocument).mockImplementationOnce(() => { throw new Error('Unsupported document'); });
  expect(() => loadLocalPdf(new Uint8Array(1))).toThrow('Unsupported document');
  expect(ports.every(port => port.terminate.mock.calls.length === 1)).toBe(true);
  expect(worker.destroy).toHaveBeenCalledOnce();
  expect(GlobalWorkerOptions.rendererPorts).toEqual([]);
});

test('forces termination of both owned workers if normal disposal does not respond', async () => {
  vi.useFakeTimers();
  task.destroy.mockReturnValue(new Promise(() => {}));
  const loading = loadLocalPdf(new Uint8Array(1));
  expect(getDocument).toHaveBeenCalledWith(expect.objectContaining({ worker, stopAtErrors: true, enableXfa: false }));
  loading.destroy();
  loading.destroy();
  expect(task.destroy).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1000);
  expect(ports.every(port => port.terminate.mock.calls.length === 1)).toBe(true);
  expect(worker.destroy).toHaveBeenCalledOnce();
});
