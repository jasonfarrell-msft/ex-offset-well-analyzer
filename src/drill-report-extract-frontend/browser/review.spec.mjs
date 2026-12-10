import { test, expect } from '@playwright/test';
import { PDFDocument, StandardFonts, rgb, degrees } from 'pdf-lib';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { extractTables } from '../server/results.mjs';

const artifactDirectory = process.env.REVIEW_ARTIFACTS;
async function screenshot(page, name) {
  if (!artifactDirectory) return;
  await mkdir(artifactDirectory, { recursive: true });
  await page.screenshot({ path: join(artifactDirectory, name), fullPage: true });
}

async function syntheticReport({ rotated = false } = {}) {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  for (let index = 0; index < 3; index += 1) {
    const sheet = pdf.addPage([612, 792]);
    if (rotated && index === 0) sheet.setRotation(degrees(180));
    sheet.drawText('SYNTHETIC DRILL REPORT', { x: 45, y: 742, size: 20, font, color: rgb(.09, .23, .24) });
    sheet.drawText('Fictional test data - not an actual well or operation', { x: 45, y: 718, size: 10, font });
    sheet.drawLine({ start: { x: 45, y: 700 }, end: { x: 567, y: 700 }, thickness: 1, color: rgb(.7, .8, .7) });
    const lines = index === 0
      ? ['Operator: Example Operator', 'Well: Synthetic Verification Well 001', 'Rig: Synthetic Rig 01', 'Report date: 2026-12-08']
      : index === 1 ? ['Run: 1', 'Start depth: 1000 ft', 'End depth: 1100 ft', 'Drilling hours: 2 hours']
        : ['Run: 2', 'Start depth: 1100 ft', 'End depth: 1250 ft', 'Drilling hours: 3 hours'];
    for (const [line, text] of lines.entries()) sheet.drawText(text, { x: 45, y: 650 - line * 38, size: 13, font });
    // An asymmetric marker makes page/rotation mistakes visible in screenshots.
    sheet.drawRectangle({ x: 45, y: 120, width: 28, height: 18, color: rgb(.15, .4, .65) });
    sheet.drawText(`Original page ${index + 1} of 3 - synthetic`, { x: 45, y: 70, size: 10, font });
  }
  const box = (page, line, text) => {
    const left = 43 / 72;
    const top = (792 - (650 - line * 38) - 14) / 72;
    const width = (font.widthOfTextAtSize(text, 13) + 4) / 72;
    return `D(${page},${left},${top},${width},${19 / 72})`;
  };
  return {
    bytes: Buffer.from(await pdf.save()),
    result: extractTables({ contents: [{
      unit: 'inch', pages: [1, 2, 3].map(pageNumber => ({ pageNumber, width: 8.5, height: 11 })),
      fields: {
        Operator: { type: 'string', valueString: 'Example Operator', confidence: .98, source: box(1, 0, 'Operator: Example Operator') },
        Well: { type: 'string', valueString: 'Synthetic Verification Well 001', confidence: .96, source: box(1, 1, 'Well: Synthetic Verification Well 001') },
        Rig: { type: 'string', valueString: 'Synthetic Rig 01', confidence: .94, source: box(1, 2, 'Rig: Synthetic Rig 01') },
        ReportDate: { type: 'date', valueDate: '2026-12-08', source: box(1, 3, 'Report date: 2026-12-08') },
        Runs: { type: 'array', confidence: .91, valueArray: [2, 3].map((page, index) => ({
          type: 'object', valueObject: {
            Run: { type: 'integer', valueInteger: index + 1, confidence: .99, source: box(page, 0, `Run: ${index + 1}`) },
            StartDepth: { type: 'string', valueString: index ? '1100 ft' : '1000 ft', confidence: .92, source: box(page, 1, `Start depth: ${index ? 1100 : 1000} ft`) },
            EndDepth: { type: 'string', valueString: index ? '1250 ft' : '1100 ft', confidence: .9, source: box(page, 2, `End depth: ${index ? 1250 : 1100} ft`) },
          },
        })) },
        Notes: { type: 'string', valueString: 'No source returned', confidence: 0 },
      },
    }] }),
  };
}

async function beginReview(page, fixture, { processingEnabled = false } = {}) {
  const errors = [];
  const externalRequests = [];
  const requests = [];
  const workers = new Set();
  page.on('worker', worker => { workers.add(worker); worker.on('close', () => workers.delete(worker)); });
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    if (!request.url().startsWith('http://127.0.0.1:5182')) externalRequests.push(request.url());
    if (request.url().includes('/api/')) requests.push(request.method());
  });
  await page.route('**/api/**', route => {
    const request = route.request();
    if (request.url().endsWith('/api/config')) return route.fulfill({ json: { enabled: true, processingEnabled, maxBytes: 2 * 1024 * 1024, maxPages: 10 } });
    if (request.method() === 'POST') {
      expect(request.headers()['x-drill-file-name']).toBe('synthetic-review.pdf');
      expect(request.postDataBuffer()).toEqual(fixture.bytes);
      return route.fulfill({ status: 202, json: { id: 'synthetic-job', status: 'running' } });
    }
    return route.fulfill({ json: { status: 'succeeded', result: fixture.result } });
  });
  await page.goto('/');
  await page.getByLabel('Report PDF').setInputFiles({ name: 'synthetic-review.pdf', mimeType: 'application/pdf', buffer: fixture.bytes });
  await page.getByRole('button', { name: 'Extract report' }).click();
  await expect(page.getByRole('heading', { name: 'Review results' })).toBeVisible();
  await expect(page.getByRole('img', { name: /Original PDF page 1/ })).toBeVisible();
  await expect(page.locator('polygon')).toHaveCount(4);
  return { errors, externalRequests, requests, workers };
}

test('desktop review aligns real PDF canvas and grounding, supports multipage selection and table-only Process', async ({ page }) => {
  await page.setViewportSize({ width: 1560, height: 1100 });
  const fixture = await syntheticReport();
  const evidence = await beginReview(page, fixture);
  const documentBox = await page.getByRole('region', { name: 'Original PDF', exact: true }).boundingBox();
  const fieldsBox = await page.getByRole('region', { name: 'Extracted values', exact: true }).boundingBox();
  expect(fieldsBox.x).toBeGreaterThan(documentBox.x + documentBox.width);
  await page.getByRole('button', { name: 'Show Well on page 1, region 1', exact: true }).click();
  await expect(page.locator('.selected-outline')).toHaveCount(1);
  // Inspect actual backing pixels: the synthetic title must have rendered.
  expect(await page.locator('canvas').evaluate(canvas => {
    const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    let nonwhite = 0;
    for (let i = 0; i < pixels.length; i += 4) if (pixels[i] < 180 && pixels[i + 1] < 180 && pixels[i + 2] < 180) nonwhite += 1;
    return nonwhite;
  })).toBeGreaterThan(500);
  const initial = await page.locator('.selected-outline').getAttribute('points');
  await screenshot(page, 'review-desktop.png');
  await page.getByRole('combobox', { name: 'PDF zoom' }).selectOption('2');
  await expect(page.locator('polygon')).toHaveCount(4);
  expect(await page.locator('.selected-outline').getAttribute('points')).toBe(initial);
  await page.getByRole('button', { name: 'Rotate PDF clockwise' }).click();
  await expect(page.locator('.selected-outline')).toHaveAttribute('points', /.+/);
  await expect.poll(() => page.locator('.selected-outline').getAttribute('points')).not.toBe(initial);
  await screenshot(page, 'review-rotated-zoom.png');
  await page.getByRole('button', { name: 'Expand Runs', exact: true }).click();
  await page.getByRole('button', { name: 'Expand Runs[1]', exact: true }).click();
  await page.getByRole('button', { name: 'Show Runs[1].StartDepth on page 2, region 1', exact: true }).click();
  await expect(page.getByRole('img', { name: /Original PDF page 2/ })).toBeVisible();
  await expect(page.locator('polygon')).toHaveCount(3);
  await page.getByRole('combobox', { name: 'PDF zoom' }).selectOption('1');
  await page.getByRole('button', { name: 'Rotate PDF clockwise' }).click();
  await page.getByRole('button', { name: 'Rotate PDF clockwise' }).click();
  await page.getByRole('button', { name: 'Rotate PDF clockwise' }).click();
  await expect(page.locator('polygon')).toHaveCount(3);
  await screenshot(page, 'review-page-two.png');
  await page.getByRole('button', { name: 'Next page' }).click();
  await expect(page.getByRole('img', { name: /Original PDF page 3/ })).toBeVisible();
  await expect(page.locator('polygon')).toHaveCount(3);
  await page.getByRole('button', { name: 'Looks good' }).click();
  await expect(page.getByRole('heading', { name: 'Process report' })).toBeFocused();
  await expect(page.getByRole('region', { name: 'Original PDF', exact: true })).toHaveCount(0);
  await expect(page.getByText('Synthetic Verification Well 001', { exact: true })).toBeVisible();
  await expect(page.getByRole('columnheader', { name: 'Source', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Process', exact: true })).toBeDisabled();
  await expect.poll(() => evidence.workers.size).toBe(0);
  await screenshot(page, 'process-table-only.png');
  await page.getByRole('button', { name: 'Back to review' }).click();
  await expect(page.getByRole('img', { name: /Original PDF page 1/ })).toBeVisible();
  await page.getByRole('button', { name: 'Choose another report' }).click();
  await expect(page.getByLabel('Report PDF')).toHaveValue('');
  await expect.poll(() => evidence.workers.size).toBe(0);
  expect(evidence.errors).toEqual([]);
  expect(evidence.externalRequests).toEqual([]);
  expect(evidence.requests.filter(method => method === 'POST')).toHaveLength(1);
});

test('mobile review stacks without page overflow and keeps source controls keyboard accessible', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await beginReview(page, await syntheticReport());
  const documentBox = await page.getByRole('region', { name: 'Original PDF', exact: true }).boundingBox();
  const fieldsBox = await page.getByRole('region', { name: 'Extracted values', exact: true }).boundingBox();
  expect(fieldsBox.y).toBeGreaterThan(documentBox.y + documentBox.height);
  const overflow = await page.evaluate(() => ({
    width: document.documentElement.scrollWidth,
    elements: [...document.querySelectorAll('body *')].filter(element => element.getBoundingClientRect().right > 390).map(element => ({
      tag: element.tagName, className: element.className, width: element.getBoundingClientRect().width, right: element.getBoundingClientRect().right,
    })).slice(0, 30),
  }));
  await screenshot(page, 'review-mobile.png');
  expect(overflow.width, JSON.stringify(overflow.elements)).toBe(390);
  const source = page.getByRole('button', { name: 'Show Operator on page 1, region 1', exact: true });
  await source.focus();
  await page.keyboard.press('Enter');
  await expect(source).toHaveAttribute('aria-pressed', 'true');
  await expect(source).toBeFocused();
  await expect(page.locator('.selected-outline')).toHaveCount(1);
  await screenshot(page, 'review-mobile.png');
});

test('native rotation is visible but ambiguous grounding is explicitly unavailable', async ({ page }) => {
  const fixture = await syntheticReport({ rotated: true });
  await page.route('**/api/**', route => route.fulfill({
    json: route.request().url().endsWith('/api/config') ? { enabled: true, maxBytes: 2 * 1024 * 1024 }
      : route.request().method() === 'POST' ? { id: 'synthetic-job' } : { status: 'succeeded', result: fixture.result },
  }));
  await page.goto('/');
  await page.getByLabel('Report PDF').setInputFiles({ name: 'synthetic-rotated.pdf', mimeType: 'application/pdf', buffer: fixture.bytes });
  await page.getByRole('button', { name: 'Extract report' }).click();
  await expect(page.getByRole('img', { name: /Original PDF page 1/ })).toBeVisible();
  await expect(page.locator('polygon')).toHaveCount(0);
  await expect(page.getByText(/cannot be mapped reliably/)).toBeVisible();
});

test('processing shows busy feedback, submits all values once and completes with a clean restart', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const fixture = await syntheticReport();
  await beginReview(page, fixture, { processingEnabled: true });
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  let submissions = 0;
  let payload;
  await page.route('**/api/process', async route => {
    submissions += 1;
    expect(route.request().headers()['x-drill-process']).toBe('1');
    payload = route.request().postDataJSON();
    await pending;
    await route.fulfill({ status: 201, json: { status: 'succeeded' } });
  });
  await page.getByRole('button', { name: 'Looks good' }).click();
  await page.getByRole('button', { name: 'Process', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Sending the extracted data to Fabric');
  await expect(page.getByRole('button', { name: 'Processing...' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Back to review' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Choose another report' })).toBeDisabled();
  expect(payload).toEqual({ analysisId: 'synthetic-job', data: fixture.result });
  expect(submissions).toBe(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  await screenshot(page, 'fabric-processing-mobile.png');
  release();
  await expect(page.getByRole('heading', { name: 'Complete', exact: true })).toBeFocused();
  await expect(page.getByRole('status')).toContainText('Report processed successfully');
  await expect(page.locator('.steps li')).toHaveCount(4);
  await screenshot(page, 'fabric-complete-mobile.png');
  await page.getByRole('button', { name: 'Process another document' }).click();
  await expect(page.getByRole('heading', { name: 'Choose a drill report' })).toBeFocused();
  await expect(page.getByLabel('Report PDF')).toHaveValue('');
  await expect(page.getByRole('button', { name: 'Extract report' })).toBeDisabled();
  expect(submissions).toBe(1);
});

test('processing errors keep the reviewed data on Step 3 without claiming completion or retrying', async ({ page }) => {
  await beginReview(page, await syntheticReport(), { processingEnabled: true });
  let submissions = 0;
  await page.route('**/api/process', async route => {
    submissions += 1;
    await route.fulfill({ status: 503, json: { error: { code: 'fabric_unavailable', message: 'Fabric is not configured.' } } });
  });
  await page.getByRole('button', { name: 'Looks good' }).click();
  await page.getByRole('button', { name: 'Process', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveText('Fabric is not configured.');
  await expect(page.getByRole('heading', { name: 'Process report' })).toBeVisible();
  await expect(page.getByText('Synthetic Verification Well 001', { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Complete', exact: true })).toHaveCount(0);
  expect(submissions).toBe(1);
});
