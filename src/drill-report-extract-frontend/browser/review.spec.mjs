import { test, expect } from '@playwright/test';
import { PDFDocument, StandardFonts, rgb, degrees } from 'pdf-lib';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { extractTables } from '../server/results.mjs';
import { createHash } from 'node:crypto';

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
  const defaultClassification = {
    documentType: 'PTTEP', route: 'extract_pttep', structureVerified: true,
    classifierAnalyzerId: 'cu_drill_report_classifier_v1', classifierApiVersion: '2025-11-01',
    classifierProjectName: 'cu-drill-report-classifier-v1', reasonCode: 'pttep_verified',
  };
  const defaultAssessment = {
    policyVersion: 1,
    status: 'drilling_evidence',
    reasonCodes: ['drilling_corroborated_by_daily_hours'],
    evidence: [{ fieldPath: 'Well', pageNumber: 1 }],
    fabricEligible: true,
  };
  await page.route('**/api/**', route => {
    const request = route.request();
    if (request.url().endsWith('/api/config')) return route.fulfill({ json: { enabled: true, processingEnabled, maxBytes: 2 * 1024 * 1024, maxPages: 62, retentionMs: 45 * 60 * 1000, analysisConcurrency: 3 } });
    if (request.url().endsWith('/api/detect-boundaries')) return route.fulfill({ json: { reports: [{ startPage: 1, endPage: 3, label: 'Synthetic report' }] } });
    if (request.method() === 'POST') {
      return route.fulfill({ status: 202, json: { id: 'synthetic-job', status: 'running' } });
    }
    return route.fulfill({ json: { status: 'succeeded', classification: defaultClassification, result: fixture.result, drillHistory: defaultAssessment } });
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
  await expect(page.getByRole('heading', { name: 'Process reports' })).toBeFocused();
  await expect(page.getByRole('region', { name: 'Original PDF', exact: true })).toHaveCount(0);
  await expect(page.getByText('Synthetic Verification Well 001', { exact: true })).toBeVisible();
  await expect(page.getByRole('columnheader', { name: 'Source', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Process', exact: true })).toBeDisabled();
  await expect.poll(() => evidence.workers.size).toBe(0);
  await screenshot(page, 'process-table-only.png');
  await page.getByRole('button', { name: 'Back to review' }).click();
  await expect(page.getByRole('img', { name: /Original PDF page 1/ })).toBeVisible();
  await page.getByRole('button', { name: 'Choose another bundle' }).click();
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
      : route.request().method() === 'POST' ? { id: 'synthetic-job' } : {
        status: 'succeeded',
        classification: {
          documentType: 'PTTEP', route: 'extract_pttep', structureVerified: true,
          classifierAnalyzerId: 'cu_drill_report_classifier_v1', classifierApiVersion: '2025-11-01',
          classifierProjectName: 'cu-drill-report-classifier-v1', reasonCode: 'pttep_verified',
        },
        result: fixture.result,
      },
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
  await expect(page.getByRole('button', { name: 'Choose another bundle' })).toBeDisabled();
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
  await expect(page.getByRole('heading', { name: 'Process reports' })).toBeVisible();
  await expect(page.getByText('Synthetic Verification Well 001', { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Complete', exact: true })).toHaveCount(0);
  expect(submissions).toBe(1);
});

test('uncertain processing outcome quarantines the report and disables resubmission', async ({ page }) => {
  await beginReview(page, await syntheticReport(), { processingEnabled: true });
  await page.route('**/api/process', route => route.fulfill({
    status: 502,
    json: { error: { code: 'processing_failed', message: 'Processing could not be confirmed.' } },
  }));
  await page.getByRole('button', { name: 'Looks good' }).click();
  await page.getByRole('button', { name: 'Process', exact: true }).click();
  await expect(page.getByText(/report is quarantined/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Process', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Retry', exact: true })).toHaveCount(0);
});

test('unrecognized processing response is quarantined instead of retried', async ({ page }) => {
  await beginReview(page, await syntheticReport(), { processingEnabled: true });
  await page.route('**/api/process', route => route.fulfill({
    status: 200,
    json: { error: { code: 'mystery_unknown_outcome', message: 'Unknown outcome.' } },
  }));
  await page.getByRole('button', { name: 'Looks good' }).click();
  await page.getByRole('button', { name: 'Process', exact: true }).click();
  await expect(page.getByText(/report is quarantined/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Process', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Retry', exact: true })).toHaveCount(0);
});

test('31-report synthetic bundle creates 31 accessible tabs and Process selection', async ({ page }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1560, height: 1100 });
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  for (let reportIndex = 0; reportIndex < 31; reportIndex += 1) {
    for (let localPage = 1; localPage <= 2; localPage += 1) {
      const pagePdf = pdf.addPage([612, 792]);
      pagePdf.drawText(`Synthetic report ${reportIndex + 1}`, { x: 45, y: 742, size: 18, font });
      pagePdf.drawText(`Page ${localPage} of 2`, { x: 45, y: 70, size: 10, font });
    }
  }
  const bytes = Buffer.from(await pdf.save());
  const expectedSha = createHash('sha256').update(bytes).digest('hex');
  const postedLineage = [];
  await page.route('**/api/**', route => {
    const request = route.request();
    if (request.url().endsWith('/api/config')) return route.fulfill({ json: {
      enabled: true, processingEnabled: true, maxBytes: 2 * 1024 * 1024, maxPages: 62,
      retentionMs: 45 * 60 * 1000, analysisConcurrency: 3,
    } });
    if (request.url().endsWith('/api/analyses') && request.method() === 'POST') {
      const index = request.headers()['x-drill-report-index'] ?? '1';
      postedLineage.push({
        sha: request.headers()['x-drill-bundle-sha256'],
        name: decodeURIComponent(request.headers()['x-drill-bundle-name'] ?? ''),
        index: Number(index),
        total: Number(request.headers()['x-drill-report-total']),
        start: Number(request.headers()['x-drill-source-start']),
        end: Number(request.headers()['x-drill-source-end']),
      });
      return route.fulfill({ status: 202, json: { id: `synthetic-job-${index}`, status: 'running' } });
    }
    const match = request.url().match(/\/api\/analyses\/synthetic-job-(\d+)$/);
    if (match) {
      const index = Number(match[1]);
      return route.fulfill({ json: {
        status: 'succeeded',
        classification: {
          documentType: 'PTTEP', route: 'extract_pttep', structureVerified: true,
          classifierAnalyzerId: 'cu_drill_report_classifier_v1', classifierApiVersion: '2025-11-01',
          classifierProjectName: 'cu-drill-report-classifier-v1', reasonCode: 'pttep_verified',
        },
        result: extractTables({ contents: [{
          unit: 'inch',
          pages: [{ pageNumber: 1, width: 8.5, height: 11 }],
          fields: {
            Report: { type: 'string', valueString: `Synthetic report ${index}`, confidence: 0.9 },
          },
        }] }),
        drillHistory: {
          policyVersion: 1,
          status: 'drilling_evidence',
          reasonCodes: ['drilling_corroborated_by_daily_hours'],
          evidence: [],
          fabricEligible: true,
        },
      } });
    }
    return route.fulfill({ status: 404, json: { error: { message: 'Not found' } } });
  });
  await page.goto('/');
  await page.getByLabel('Report PDF').setInputFiles({ name: 'BG-1633.pdf', mimeType: 'application/pdf', buffer: bytes });
  await page.getByRole('button', { name: 'Extract report' }).click();
  await expect(page.getByRole('tab')).toHaveCount(31, { timeout: 80_000 });
  expect(postedLineage).toHaveLength(31);
  postedLineage.sort((a, b) => a.index - b.index);
  for (const [offset, entry] of postedLineage.entries()) {
    expect(entry.sha).toBe(expectedSha);
    expect(entry.sha).toMatch(/^[0-9a-f]{64}$/);
    expect(entry.name).toBe('BG-1633.pdf');
    expect(entry.index).toBe(offset + 1);
    expect(entry.total).toBe(31);
    expect(entry.start).toBe(offset * 2 + 1);
    expect(entry.end).toBe(offset * 2 + 2);
  }
  await expect(page.getByRole('heading', { name: 'Review results' })).toBeVisible();
  await screenshot(page, 'batch-review-tabs-desktop.png');
  await page.getByRole('button', { name: 'Looks good' }).click();
  await expect(page.getByRole('heading', { name: 'Process reports' })).toBeVisible();
  await expect(page.getByText('31 of 31 eligible selected')).toBeVisible();
  await screenshot(page, 'batch-process-selection-desktop.png');
});

test('mixed offset-well batch supports keyboard tabs, evidence jumps, eligible-only selection, and 5-bucket Complete counts', async ({ page }) => {
  await page.setViewportSize({ width: 1560, height: 1100 });
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  for (let reportIndex = 0; reportIndex < 3; reportIndex += 1) {
    for (let localPage = 1; localPage <= 2; localPage += 1) {
      const sheet = pdf.addPage([612, 792]);
      sheet.drawText(`Synthetic DDR ${reportIndex + 1}`, { x: 45, y: 742, size: 18, font });
      sheet.drawText(`Activity line for report ${reportIndex + 1} page ${localPage}`, { x: 45, y: 650, size: 13, font });
      sheet.drawText(`Page ${localPage} of 2`, { x: 45, y: 70, size: 10, font });
    }
  }
  const bytes = Buffer.from(await pdf.save());
  const box = (pageNumber) => `D(${pageNumber},0.6,1.6,4.5,0.35)`;
  const resultsByIndex = {
    1: {
      result: extractTables({ contents: [{
        unit: 'inch', pages: [{ pageNumber: 1, width: 8.5, height: 11 }, { pageNumber: 2, width: 8.5, height: 11 }],
        fields: {
          well_id: { type: 'string', valueString: 'SYN-DRILL-01', confidence: 0.96, source: box(1) },
          report_date: { type: 'date', valueDate: '2026-06-15', confidence: 0.95, source: box(1) },
          reported_drilling_hours: { type: 'number', valueNumber: 15.5, confidence: 0.94, source: box(2) },
        },
      }] }),
      drillHistory: {
        policyVersion: 1, status: 'drilling_evidence', reasonCodes: ['drilling_corroborated_by_daily_hours'],
        evidence: [{ fieldPath: 'reported_drilling_hours', pageNumber: 2 }, { fieldPath: 'well_id', pageNumber: 1 }],
        fabricEligible: true,
      },
    },
    2: {
      result: extractTables({ contents: [{
        unit: 'inch', pages: [{ pageNumber: 1, width: 8.5, height: 11 }, { pageNumber: 2, width: 8.5, height: 11 }],
        fields: {
          well_id: { type: 'string', valueString: 'SYN-MOVE-02', confidence: 0.95, source: box(1) },
          reported_drilling_hours: { type: 'number', valueNumber: 0, confidence: 0.95, source: box(1) },
        },
      }] }),
      drillHistory: {
        policyVersion: 1, status: 'rig_move_only', reasonCodes: ['rig_move_only_confirmed'],
        evidence: [{ fieldPath: 'reported_drilling_hours', pageNumber: 1 }],
        fabricEligible: false,
      },
    },
    3: {
      result: extractTables({ contents: [{
        unit: 'inch', pages: [{ pageNumber: 1, width: 8.5, height: 11 }, { pageNumber: 2, width: 8.5, height: 11 }],
        fields: {
          well_id: { type: 'string', valueString: 'SYN-HELD-03', confidence: 0.95, source: box(1) },
          reported_drilling_hours: { type: 'number', valueNumber: 12, confidence: 0.95, source: box(1) },
        },
      }] }),
      drillHistory: {
        policyVersion: 1, status: 'drilling_evidence', reasonCodes: ['drilling_corroborated_by_daily_hours', 'missing_report_date'],
        evidence: [{ fieldPath: 'reported_drilling_hours', pageNumber: 1 }],
        fabricEligible: false,
      },
    },
  };
  const processedIds = [];
  await page.route('**/api/**', route => {
    const request = route.request();
    if (request.url().endsWith('/api/config')) return route.fulfill({ json: {
      enabled: true, processingEnabled: true, maxBytes: 2 * 1024 * 1024, maxPages: 62,
      retentionMs: 45 * 60 * 1000, analysisConcurrency: 3,
    } });
    if (request.url().endsWith('/api/analyses') && request.method() === 'POST') {
      const idx = request.headers()['x-drill-report-index'];
      return route.fulfill({ status: 202, json: { id: `mixed-job-${idx}`, status: 'running' } });
    }
    const match = request.url().match(/\/api\/analyses\/mixed-job-(\d+)$/);
    if (match) return route.fulfill({ json: {
      status: 'succeeded',
      classification: {
        documentType: 'PTTEP', route: 'extract_pttep', structureVerified: true,
        classifierAnalyzerId: 'cu_drill_report_classifier_v1', classifierApiVersion: '2025-11-01',
        classifierProjectName: 'cu-drill-report-classifier-v1', reasonCode: 'pttep_verified',
      },
      ...resultsByIndex[Number(match[1])],
    } });
    if (request.url().endsWith('/api/process')) {
      processedIds.push(request.postDataJSON().analysisId);
      return route.fulfill({ status: 201, json: { status: 'succeeded' } });
    }
    return route.fulfill({ status: 404, json: { error: { message: 'Not found' } } });
  });

  await page.goto('/');
  await page.getByLabel('Report PDF').setInputFiles({ name: 'synthetic-mixed.pdf', mimeType: 'application/pdf', buffer: bytes });
  await page.getByRole('button', { name: 'Extract report' }).click();
  await expect(page.getByRole('heading', { name: 'Review results' })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('tab')).toHaveCount(3);
  await expect(page.getByRole('tab').nth(0)).toContainText('Drilling evidence');
  await expect(page.getByRole('tab').nth(1)).toContainText('Skip: rig move only');
  await expect(page.getByRole('tab').nth(2)).toContainText('Held: missing ID/date');

  // Click evidence link on Report 1 to jump to page 2 and highlight
  await page.getByRole('button', { name: 'reported_drilling_hours: Page 2 (bundle p. 2)' }).click();
  await expect(page.getByRole('img', { name: /Original PDF page 2/ })).toBeVisible();
  await expect(page.locator('.selected-outline')).toHaveCount(1);
  await screenshot(page, 'offset-review-assessment-desktop.png');

  // Keyboard tab navigation to Report 2 and Report 3
  const tab0 = page.getByRole('tab').nth(0);
  await tab0.focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('tab').nth(1)).toBeFocused();
  await expect(page.getByText('reported_drilling_hours: Page 1 (bundle p. 3)')).toBeVisible();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('tab').nth(2)).toBeFocused();
  await expect(page.getByText(/Drilling evidence found — held: missing or unverified well ID or report date\./)).toBeVisible();

  // Advance to Process: only 1 of 1 eligible is selected; skipped & held are disabled/unchecked
  await page.getByRole('button', { name: 'Looks good' }).click();
  await expect(page.getByText('1 of 1 eligible selected')).toBeVisible();
  const checkboxes = page.getByRole('checkbox');
  await expect(checkboxes.nth(0)).toBeChecked();
  await expect(checkboxes.nth(0)).toBeEnabled();
  await expect(checkboxes.nth(1)).not.toBeChecked();
  await expect(checkboxes.nth(1)).toBeDisabled();
  await expect(checkboxes.nth(2)).not.toBeChecked();
  await expect(checkboxes.nth(2)).toBeDisabled();
  await screenshot(page, 'offset-process-mixed-desktop.png');

  await page.getByRole('button', { name: 'Process', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Complete', exact: true })).toBeFocused();
  expect(processedIds).toEqual(['mixed-job-1']);
  const counts = await page.locator('.completion-summary > div').evaluateAll(nodes =>
    nodes.map(node => `${node.querySelector('span').textContent}:${node.querySelector('strong').textContent}`));
  expect(counts).toEqual(['Saved:1', 'Declined:0', 'Policy skips:1', 'Held:1', 'User-deselected:0', 'Failed:0']);
  await screenshot(page, 'offset-complete-summary-desktop.png');
});

test('classifier tags PTTEP/KOC/other tabs, extracts & processes eligible KOC and PTTEP, and declines other', async ({ page }) => {
  await page.setViewportSize({ width: 1560, height: 1100 });
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const titles = ['SYNTHETIC PTTEP DDR', 'SYNTHETIC KOC DDR (OPERATIONAL DISTRIBUTION)', 'SYNTHETIC UNRECOGNIZED MEMO'];
  for (let i = 0; i < 3; i += 1) {
    const sheet = pdf.addPage([612, 792]);
    sheet.drawText(titles[i], { x: 45, y: 742, size: 16, font });
    sheet.drawText('Page 1 of 1', { x: 45, y: 70, size: 10, font });
  }
  const bytes = Buffer.from(await pdf.save());
  const box = 'D(1,0.6,1.6,4.5,0.35)';
  const pttepResult = extractTables({ contents: [{
    unit: 'inch', pages: [{ pageNumber: 1, width: 8.5, height: 11 }],
    fields: {
      well_id: { type: 'string', valueString: 'SYN-PTTEP-01', confidence: 0.96, source: box },
      report_date: { type: 'date', valueDate: '2026-08-14', confidence: 0.95, source: box },
      reported_drilling_hours: { type: 'number', valueNumber: 18, confidence: 0.94, source: box },
    },
  }] });
  const kocResult = extractTables({ contents: [{
    unit: 'inch', pages: [{ pageNumber: 1, width: 8.5, height: 11 }],
    fields: {
      well_id: { type: 'string', valueString: 'SYN-BG-101', confidence: 0.95, source: box },
      report_date: { type: 'date', valueDate: '2020-01-04', confidence: 0.91, source: box },
      reported_drilling_hours: { type: 'number', valueNumber: 16, confidence: 0.92, source: box },
      hours_trips: { type: 'number', valueNumber: 4, confidence: 0.92, source: box },
      hours_other: { type: 'number', valueNumber: 4, confidence: 0.92, source: box },
    },
  }] });
  const responses = {
    1: {
      status: 'succeeded',
      classification: {
        documentType: 'PTTEP', route: 'extract_pttep', structureVerified: true,
        classifierAnalyzerId: 'cu_drill_report_classifier_v1', classifierApiVersion: '2025-11-01',
        classifierProjectName: 'cu-drill-report-classifier-v1', reasonCode: 'pttep_verified',
      },
      result: pttepResult,
      drillHistory: {
        policyVersion: 1, status: 'drilling_evidence', reasonCodes: ['drilling_corroborated_by_daily_hours'],
        evidence: [{ fieldPath: 'well_id', pageNumber: 1 }], fabricEligible: true,
      },
    },
    2: {
      status: 'succeeded',
      classification: {
        documentType: 'KOC', route: 'extract_koc', structureVerified: true,
        classifierAnalyzerId: 'cu_drill_report_classifier_v1', classifierApiVersion: '2025-11-01',
        classifierProjectName: 'cu-drill-report-classifier-v1', reasonCode: 'koc_verified',
      },
      result: kocResult,
      drillHistory: {
        policyVersion: 1, status: 'drilling_evidence', reasonCodes: ['drilling_corroborated_by_daily_hours'],
        evidence: [{ fieldPath: 'reported_drilling_hours', pageNumber: 1 }, { fieldPath: 'well_id', pageNumber: 1 }],
        fabricEligible: true,
      },
    },
    3: {
      status: 'succeeded',
      classification: {
        documentType: 'other', route: 'declined', structureVerified: true,
        classifierAnalyzerId: 'cu_drill_report_classifier_v1', classifierApiVersion: '2025-11-01',
        classifierProjectName: 'cu-drill-report-classifier-v1', reasonCode: 'other_unrecognized',
      },
      result: null,
      drillHistory: null,
    },
  };
  const processedIds = [];
  await page.route('**/api/**', route => {
    const request = route.request();
    if (request.url().endsWith('/api/config')) return route.fulfill({ json: {
      enabled: true, processingEnabled: true, maxBytes: 2 * 1024 * 1024, maxPages: 62,
      retentionMs: 45 * 60 * 1000, analysisConcurrency: 3,
    } });
    if (request.url().endsWith('/api/analyses') && request.method() === 'POST') {
      const idx = request.headers()['x-drill-report-index'];
      return route.fulfill({ status: 202, json: { id: `cls-job-${idx}`, status: 'running', stage: 'classifying' } });
    }
    const match = request.url().match(/\/api\/analyses\/cls-job-(\d+)$/);
    if (match) return route.fulfill({ json: responses[Number(match[1])] });
    if (request.url().endsWith('/api/process')) {
      processedIds.push(request.postDataJSON().analysisId);
      return route.fulfill({ status: 201, json: { status: 'succeeded' } });
    }
    return route.fulfill({ status: 404, json: { error: { message: 'Not found' } } });
  });

  await page.goto('/');
  await page.getByLabel('Report PDF').setInputFiles({ name: 'synthetic-koc-pttep-other.pdf', mimeType: 'application/pdf', buffer: bytes });
  await page.getByRole('button', { name: 'Extract report' }).click();
  await expect(page.getByRole('heading', { name: 'Review results' })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('tab').nth(0)).toContainText('PTTEP');
  await expect(page.getByRole('tab').nth(1)).toContainText('KOC');
  await expect(page.getByRole('tab').nth(2)).toContainText('Other');

  // Inspect KOC tab: full PDF + overlays on left, KOC extracted table + Offset assessment on right
  await page.getByRole('tab').nth(1).click();
  await expect(page.getByText('SYN-BG-101')).toBeVisible();
  await expect(page.getByRole('img', { name: /Original PDF page 1/ })).toBeVisible();
  await page.getByRole('button', { name: 'reported_drilling_hours: Page 1 (bundle p. 2)' }).click();
  await expect(page.locator('.selected-outline')).toHaveCount(1);
  await screenshot(page, 'koc-review-extracted-desktop.png');

  // Inspect Other tab: Review declined
  await page.getByRole('tab').nth(2).click();
  await expect(page.getByText('Other / unrecognized report — review declined')).toBeVisible();

  // Advance to Process: PTTEP and eligible KOC are checked/enabled; Other is declined/disabled
  await page.getByRole('button', { name: 'Looks good' }).click();
  await expect(page.getByText('2 of 2 eligible selected')).toBeVisible();
  const checkboxes = page.getByRole('checkbox');
  await expect(checkboxes.nth(0)).toBeChecked();
  await expect(checkboxes.nth(0)).toBeEnabled();
  await expect(checkboxes.nth(1)).toBeChecked();
  await expect(checkboxes.nth(1)).toBeEnabled();
  await expect(checkboxes.nth(2)).not.toBeChecked();
  await expect(checkboxes.nth(2)).toBeDisabled();
  await screenshot(page, 'koc-process-mixed-desktop.png');

  await page.getByRole('button', { name: 'Process', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Complete', exact: true })).toBeFocused();
  expect(processedIds).toEqual(['cls-job-1', 'cls-job-2']);
  const counts = await page.locator('.completion-summary > div').evaluateAll(nodes =>
    nodes.map(node => `${node.querySelector('span').textContent}:${node.querySelector('strong').textContent}`));
  expect(counts).toEqual(['Saved:2', 'Declined:1', 'Policy skips:0', 'Held:0', 'User-deselected:0', 'Failed:0']);
});

test('reviewer can explicitly accept a held needs_review report in Review and submit override to Process', async ({ page }) => {
  await page.setViewportSize({ width: 1560, height: 1100 });
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const sheet = pdf.addPage([612, 792]);
  sheet.drawText('SYNTHETIC KOC HELD REPORT', { x: 45, y: 742, size: 16, font });
  sheet.drawText('Page 1 of 1', { x: 45, y: 70, size: 10, font });
  const bytes = Buffer.from(await pdf.save());
  const box = 'D(1,0.6,1.6,4.5,0.35)';
  const kocResult = extractTables({ contents: [{
    unit: 'inch', pages: [{ pageNumber: 1, width: 8.5, height: 11 }],
    fields: {
      well_id: { type: 'string', valueString: 'SYN-BG-HOLD', confidence: 0.95, source: box },
      reported_drilling_hours: { type: 'number', valueNumber: 0, confidence: 0.91, source: box },
    },
  }] });
  let postedBody = null;
  await page.route('**/api/**', route => {
    const request = route.request();
    if (request.url().endsWith('/api/config')) return route.fulfill({ json: {
      enabled: true, processingEnabled: true, maxBytes: 2 * 1024 * 1024, maxPages: 62,
      retentionMs: 45 * 60 * 1000, analysisConcurrency: 3,
    } });
    if (request.url().endsWith('/api/analyses') && request.method() === 'POST') {
      return route.fulfill({ status: 202, json: { id: 'ovr-job-1', status: 'running', stage: 'classifying' } });
    }
    if (request.url().endsWith('/api/analyses/ovr-job-1')) {
      return route.fulfill({ json: {
        status: 'succeeded',
        classification: {
          documentType: 'KOC', route: 'extract_koc', structureVerified: true,
          classifierAnalyzerId: 'cu_drill_report_classifier_v1', classifierApiVersion: '2025-11-01',
          classifierProjectName: 'cu-drill-report-classifier-v1', reasonCode: 'koc_verified',
        },
        result: kocResult,
        drillHistory: {
          policyVersion: 1, status: 'needs_review', reasonCodes: ['non_drilling_activity_requires_review'],
          evidence: [{ fieldPath: 'reported_drilling_hours', pageNumber: 1 }], fabricEligible: false,
        },
      } });
    }
    if (request.url().endsWith('/api/process')) {
      postedBody = request.postDataJSON();
      return route.fulfill({ status: 201, json: { status: 'succeeded' } });
    }
    return route.fulfill({ status: 404, json: { error: { message: 'Not found' } } });
  });

  await page.goto('/');
  await page.getByLabel('Report PDF').setInputFiles({ name: 'synthetic-held-koc.pdf', mimeType: 'application/pdf', buffer: bytes });
  await page.getByRole('button', { name: 'Extract report' }).click();
  await expect(page.getByRole('heading', { name: 'Review results' })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('tab').nth(0)).toContainText('Needs review');

  await page.getByLabel(/Optional reviewer note/).fill('Verified drilling details against PDF');
  await page.getByRole('button', { name: 'Accept for Fabric' }).click();
  await expect(page.getByRole('button', { name: 'Undo acceptance' })).toBeVisible();
  await expect(page.getByRole('tab').nth(0)).toContainText('Accepted (override)');

  await page.getByRole('button', { name: 'Looks good' }).click();
  await expect(page.getByText('1 of 1 eligible selected')).toBeVisible();
  await expect(page.getByText('Accepted (override)')).toBeVisible();
  await expect(page.getByRole('checkbox')).toBeChecked();
  await expect(page.getByRole('checkbox')).toBeEnabled();

  await page.getByRole('button', { name: 'Process', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Complete', exact: true })).toBeFocused();
  expect(postedBody?.allowNeedsReviewOverride).toBe(true);
  expect(postedBody?.overrideNote).toBe('Verified drilling details against PDF');
  await expect(page.getByText(/1 of 1 saved report included explicit reviewer approval/i)).toBeVisible();
});
