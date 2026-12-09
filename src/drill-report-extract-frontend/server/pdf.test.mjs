import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument } from 'pdf-lib';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { validatePdf } from './pdf.mjs';

test('counts real PDF pages and rejects malformed or over-limit PDFs', async () => {
  const document = await PDFDocument.create();
  document.addPage();
  assert.equal(await validatePdf(Buffer.from(await document.save()), 10), 1);
  document.addPage();
  await assert.rejects(validatePdf(Buffer.from(await document.save()), 1), { code: 'page_limit' });
  await assert.rejects(validatePdf(Buffer.from('%PDF-invalid'), 10), { code: 'invalid_pdf' });
  await assert.rejects(validatePdf(Buffer.from('not a pdf'), 10), { code: 'invalid_pdf' });
  document.context.trailerInfo.Encrypt = document.context.register(document.context.obj({ Filter: 'Standard' }));
  await assert.rejects(validatePdf(Buffer.from(await document.save()), 10), { code: 'invalid_pdf' });
});

test('reports worker bootstrap failure as service unavailability, not an invalid PDF', async () => {
  const document = await PDFDocument.create();
  document.addPage();
  const encoded = Buffer.from(await document.save()).toString('base64');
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

test('reports the unchanged validation deadline as a service timeout', async t => {
  const document = await PDFDocument.create();
  document.addPage();
  const bytes = Buffer.from(await document.save());
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const validation = validatePdf(bytes, 10);
  t.mock.timers.tick(5000);
  await assert.rejects(validation, { status: 503, code: 'pdf_validation_timeout' });
});
