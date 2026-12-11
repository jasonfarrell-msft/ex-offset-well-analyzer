import { test, expect } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { completeCounterRanges, footerResetRanges, sanitizeBoundaryLabel, splitPdfBundle } from './boundary-detection.mjs';

test('recognizes one complete counter report and merged counter sequences', () => {
  expect(completeCounterRanges([{ current: 1, total: 3 }, { current: 2, total: 3 }, { current: 3, total: 3 }], 3))
    .toEqual([{ startPage: 1, endPage: 3 }]);
  expect(completeCounterRanges([
    { current: 1, total: 2 }, { current: 2, total: 2 },
    { current: 1, total: 3 }, { current: 2, total: 3 }, { current: 3, total: 3 },
  ], 5)).toEqual([{ startPage: 1, endPage: 2 }, { startPage: 3, endPage: 5 }]);
  expect(completeCounterRanges([{ current: 1, total: 2 }, { current: 1, total: 2 }], 2)).toBeNull();
});

test('recognizes recurring footer counter resets and sanitizes labels', () => {
  expect(footerResetRanges([
    { current: 1, total: 2 }, { current: 2, total: 2 },
    { current: 1, total: 2 }, { current: 2, total: 2 },
  ])).toEqual([{ startPage: 1, endPage: 2 }, { startPage: 3, endPage: 4 }]);
  expect(sanitizeBoundaryLabel('<script>é', 'Fallback')).toBe('_script_');
  expect(sanitizeBoundaryLabel('Rig 1 (DDR)', 'Fallback')).toBe('Rig 1 (DDR)');
});

test('local heuristics never create more than 31 reports', () => {
  const counters = [];
  for (let report = 0; report < 32; report += 1) {
    counters.push({ current: 1, total: 2 }, { current: 2, total: 2 });
  }
  expect(completeCounterRanges(counters, 64)).toBeNull();
  expect(footerResetRanges([
    ...Array.from({ length: 64 }, (_, index) => ({ current: index % 2 === 0 ? 1 : 2, total: 2 })),
  ])?.length <= 31).toBe(false);
});

test('splits a synthetic PDF into local 1-to-1 report files', async () => {
  const pdf = await PDFDocument.create();
  pdf.addPage([612, 792]);
  pdf.addPage([612, 792]);
  pdf.addPage([612, 792]);
  const bytes = await pdf.save();
  const reports = await splitPdfBundle(bytes, [
    { startPage: 1, endPage: 1, label: 'Report A' },
    { startPage: 2, endPage: 3, label: 'Report B' },
  ]);
  expect(reports).toHaveLength(2);
  expect(reports[0].file.name).toBe('Report A.pdf');
  expect(reports[1].file.name).toBe('Report B.pdf');
  expect(reports[0].startPage).toBe(1);
  expect(reports[1].endPage).toBe(3);
  for (const report of reports) {
    const loaded = await PDFDocument.load(await report.file.arrayBuffer());
    expect(loaded.getPageCount()).toBe(report.endPage - report.startPage + 1);
  }
});
