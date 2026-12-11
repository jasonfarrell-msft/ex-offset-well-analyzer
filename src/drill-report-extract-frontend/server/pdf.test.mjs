import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument } from 'pdf-lib';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createPdfValidator, PDF_VALIDATION_TIMEOUT_MS, shutdownPdfValidator, validatePdf } from './pdf.mjs';

async function makeValidPdf(pages = 1) {
  const document = await PDFDocument.create();
  for (let i = 0; i < pages; i += 1) document.addPage();
  return Buffer.from(await document.save());
}

test('counts real PDF pages, supports plain Uint8Array, recycles on invalid/over-limit PDFs, and recovers', async t => {
  t.after(() => shutdownPdfValidator());
  const onePage = await makeValidPdf(1);
  const twoPages = await makeValidPdf(2);
  assert.equal(await validatePdf(onePage, 10), 1);
  // Plain non-Buffer Uint8Array must also validate cleanly.
  assert.equal(await validatePdf(new Uint8Array(onePage), 10), 1);
  // Caller buffer must not be detached by worker postMessage.
  assert.equal(onePage.subarray(0, 5).toString('ascii'), '%PDF-');
  await assert.rejects(validatePdf(twoPages, 1), { code: 'page_limit' });
  await assert.rejects(validatePdf(Buffer.from('%PDF-invalid'), 10), { code: 'invalid_pdf' });
  await assert.rejects(validatePdf(Buffer.from('not a pdf'), 10), { code: 'invalid_pdf' });
  const encrypted = await PDFDocument.create();
  encrypted.addPage();
  encrypted.context.trailerInfo.Encrypt = encrypted.context.register(encrypted.context.obj({ Filter: 'Standard' }));
  await assert.rejects(validatePdf(Buffer.from(await encrypted.save()), 10), { code: 'invalid_pdf' });
  // Subsequent valid PDF succeeds cleanly after invalid/encrypted recycles.
  assert.equal(await validatePdf(twoPages, 10), 2);
});

test('proactively recycles warm worker at reuse limit and heap threshold to prevent pdf-lib cache accumulation', async t => {
  const validPdf = await makeValidPdf(1);
  const byReuse = createPdfValidator({ maxValidationsPerWorker: 2 });
  t.after(() => byReuse.shutdown({ permanent: true }));
  assert.equal(await byReuse.validate(validPdf, 10), 1);
  assert.equal(byReuse.hasWarmWorker(), true);
  assert.equal(await byReuse.validate(validPdf, 10), 1);
  // Second validation hits maxValidationsPerWorker=2 and recycles proactively.
  assert.equal(byReuse.hasWarmWorker(), false);
  assert.equal(await byReuse.validate(validPdf, 10), 1);
  assert.equal(byReuse.hasWarmWorker(), true);

  // Heap high-water threshold recycles immediately when exceeded.
  const byHeap = createPdfValidator({ heapRecycleBytes: 1 });
  t.after(() => byHeap.shutdown({ permanent: true }));
  assert.equal(await byHeap.validate(validPdf, 10), 1);
  assert.equal(byHeap.hasWarmWorker(), false);

  // Permanent shutdown rejects subsequent calls without resurrecting a worker.
  byHeap.shutdown({ permanent: true });
  await assert.rejects(byHeap.validate(validPdf, 10), { status: 503, code: 'pdf_validator_unavailable' });
  assert.equal(byHeap.hasWarmWorker(), false);
});

test('serializes concurrent validations over one warm reusable worker', async t => {
  const validator = createPdfValidator();
  t.after(() => validator.shutdown());
  const pdfs = await Promise.all([1, 2, 3, 2, 1, 3].map(pages => makeValidPdf(pages)));
  const counts = await Promise.all(pdfs.map(bytes => validator.validate(bytes, 10)));
  assert.deepEqual(counts, [1, 2, 3, 2, 1, 3]);
  assert.equal(validator.hasWarmWorker(), true);
});

test('reports worker bootstrap failure as service unavailability, not an invalid PDF', async () => {
  const encoded = (await makeValidPdf(1)).toString('base64');
  const script = `
    const { validatePdf } = await import(${JSON.stringify(new URL('./pdf.mjs', import.meta.url).href)});
    try {
      await validatePdf(Buffer.from(${JSON.stringify(encoded)}, 'base64'), 10);
      console.log(JSON.stringify({ accepted: true }));
    } catch (error) {
      console.log(JSON.stringify({ status: error.status, code: error.code }));
    }
  `;
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '--eval', script], { timeout: 10_000 });
  assert.deepEqual(JSON.parse(stdout), { status: 503, code: 'pdf_validator_unavailable' });
});

test('enforces 15s execution timeout, recycles timed-out worker, and recovers on next valid PDF', async t => {
  const validator = createPdfValidator();
  t.after(() => validator.shutdown());
  const bytes = await makeValidPdf(1);
  assert.equal(PDF_VALIDATION_TIMEOUT_MS, 15_000);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const timedOut = validator.validate(bytes, 10);
  t.mock.timers.tick(PDF_VALIDATION_TIMEOUT_MS);
  await assert.rejects(timedOut, { status: 503, code: 'pdf_validation_timeout' });
  assert.equal(validator.hasWarmWorker(), false);
  t.mock.timers.reset();
  // Next valid PDF spawns a fresh worker and succeeds.
  assert.equal(await validator.validate(bytes, 10), 1);
  assert.equal(validator.hasWarmWorker(), true);
});

test('bounds total wait time and recycles cleanly after worker OOM or stall', async t => {
  const validPdf = await makeValidPdf(1);
  // Test worker that stalls on "%PDF-stall", OOMs on "%PDF-oom", and otherwise returns 2 pages.
  const workerSource = `
    import { parentPort } from 'node:worker_threads';
    parentPort.on('message', ({ id, bytes }) => {
      const head = Buffer.from(bytes).subarray(0, 10).toString('ascii');
      if (head.startsWith('%PDF-stall')) return;
      if (head.startsWith('%PDF-oom')) {
        const leak = [];
        while (true) leak.push('x'.repeat(4 * 1024 * 1024));
      }
      parentPort.postMessage({ id, pages: 2, heapUsed: 1024 });
    });
  `;
  const workerUrl = new URL(`data:text/javascript;base64,${Buffer.from(workerSource).toString('base64')}`);
  const validator = createPdfValidator({
    workerUrl,
    executionTimeoutMs: 400,
    totalTimeoutMs: 120,
    resourceLimits: { maxOldGenerationSizeMb: 24, maxYoungGenerationSizeMb: 8, stackSizeMb: 4 },
  });
  t.after(() => validator.shutdown({ permanent: true }));

  // Queued caller hits bounded total wait timeout while first job stalls, then stall hits execution timeout and recycles.
  const stalled = validator.validate(Buffer.from('%PDF-stall'), 10);
  const queued = validator.validate(validPdf, 10);
  await assert.rejects(queued, { status: 503, code: 'pdf_validation_timeout' });
  await assert.rejects(stalled, { status: 503, code: 'pdf_validation_timeout' });
  assert.equal(validator.hasWarmWorker(), false);

  // Worker recovers cleanly on next valid PDF.
  assert.equal(await validator.validate(validPdf, 10), 2);
  assert.equal(validator.hasWarmWorker(), true);

  // Worker OOM classifies as 422 pdf_complexity_limit, recycles, and recovers cleanly.
  const oomValidator = createPdfValidator({
    workerUrl,
    executionTimeoutMs: 5000,
    totalTimeoutMs: 5000,
    resourceLimits: { maxOldGenerationSizeMb: 16, maxYoungGenerationSizeMb: 4, stackSizeMb: 4 },
  });
  t.after(() => oomValidator.shutdown({ permanent: true }));
  await assert.rejects(oomValidator.validate(Buffer.from('%PDF-oom'), 10), { status: 422, code: 'pdf_complexity_limit' });
  assert.equal(oomValidator.hasWarmWorker(), false);
  assert.equal(await oomValidator.validate(validPdf, 10), 2);
});
