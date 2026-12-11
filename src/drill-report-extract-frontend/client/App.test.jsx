import React from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { App, Results, confidenceLabel } from './App.jsx';
import { detectPdfBoundaries, splitPdfBundle, sha256Hex } from './boundary-detection.mjs';

vi.mock('./DocumentViewer.jsx', () => ({
  DocumentViewer: ({ file }) => <section aria-label="Original PDF">{file.name}</section>,
}));

vi.mock('./boundary-detection.mjs', () => ({
  detectPdfBoundaries: vi.fn(async () => ({
    reports: [
      { startPage: 1, endPage: 2, label: 'Report A' },
      { startPage: 3, endPage: 4, label: 'Report B' },
    ],
    method: 'outline',
  })),
  splitPdfBundle: vi.fn(async (_bytes, reports) => reports.map((report, index) => ({
    ...report,
    file: new File(['%PDF-synthetic'], `report-${index + 1}.pdf`, { type: 'application/pdf' }),
  }))),
  sha256Hex: vi.fn(async () => '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'),
}));

const pttepCls = {
  documentType: 'PTTEP', route: 'extract_pttep', structureVerified: true,
  classifierAnalyzerId: 'cu_drill_report_classifier_v1', classifierApiVersion: '2025-11-01',
  classifierProjectName: 'cu-drill-report-classifier-v1', reasonCode: 'pttep_verified',
};
const kocCls = {
  documentType: 'KOC', route: 'extract_koc', structureVerified: true,
  classifierAnalyzerId: 'cu_drill_report_classifier_v1', classifierApiVersion: '2025-11-01',
  classifierProjectName: 'cu-drill-report-classifier-v1', reasonCode: 'koc_verified',
};
const otherCls = {
  documentType: 'other', route: 'declined', structureVerified: true,
  classifierAnalyzerId: 'cu_drill_report_classifier_v1', classifierApiVersion: '2025-11-01',
  classifierProjectName: 'cu-drill-report-classifier-v1', reasonCode: 'other_unrecognized',
};

beforeEach(() => { vi.spyOn(window, 'scrollTo').mockImplementation(() => {}); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });

test('expands nested object/array groups and preserves confidence labels', () => {
  render(<Results result={{ tables: [{ name: 'Document 1', rows: [
    { path: 'Report', value: 'Object', confidence: 0.95 },
    { path: 'Report.Well', value: 'Synthetic Well', confidence: 0 },
    { path: 'Report.Runs', value: '2 items', confidence: null },
    { path: 'Report.Runs[1]', value: 'Object', confidence: 0.8 },
  ] }], truncated: false }} />);
  expect(screen.queryByText('Synthetic Well')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Expand Report' }));
  expect(screen.getByText('Synthetic Well')).toBeTruthy();
  expect(confidenceLabel(0.93456)).toBe('93.46%');
  expect(confidenceLabel(undefined)).toBe('Unavailable');
});

test('rejects an oversized local file without splitting or uploading', async () => {
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ enabled: true, maxBytes: 2, maxPages: 62, processingEnabled: false }) });
  vi.stubGlobal('fetch', fetch);
  render(<App />);
  await waitFor(() => expect(screen.getByLabelText('Report PDF').disabled).toBe(false));
  fireEvent.change(screen.getByLabelText('Report PDF'), { target: { files: [new File(['too big'], 'bundle.pdf', { type: 'application/pdf' })] } });
  fireEvent.click(screen.getByRole('button', { name: 'Extract report' }));
  expect((await screen.findByRole('alert')).textContent).toContain('at most 2 MiB');
  expect(fetch).toHaveBeenCalledTimes(1);
});

test('BG-1633-style 31-report batch sends immutable bundle SHA and filename on every analysis', async () => {
  vi.useFakeTimers();
  const reports = Array.from({ length: 31 }, (_, index) => ({
    startPage: index * 2 + 1,
    endPage: index * 2 + 2,
    label: `Report ${index + 1}`,
  }));
  vi.mocked(detectPdfBoundaries).mockResolvedValueOnce({ reports, method: 'outline' });
  vi.mocked(splitPdfBundle).mockResolvedValueOnce(reports.map((report, index) => ({
    ...report,
    file: new File(['%PDF-synthetic'], `BG-1633-report-${index + 1}.pdf`, { type: 'application/pdf' }),
  })));
  vi.mocked(sha256Hex).mockResolvedValueOnce('0123456789abcdef'.repeat(4));
  const posted = [];
  const fetch = vi.fn(async (url, options) => {
    if (url === '/api/config') return { ok: true, json: async () => ({
      enabled: true, processingEnabled: true, maxBytes: 2 * 1024 * 1024, maxPages: 62,
      retentionMs: 45 * 60 * 1000, analysisConcurrency: 3,
    }) };
    if (url === '/api/analyses' && options?.method === 'POST') {
      posted.push({
        sha: options.headers['X-Drill-Bundle-Sha256'],
        name: decodeURIComponent(options.headers['X-Drill-Bundle-Name']),
        index: Number(options.headers['X-Drill-Report-Index']),
        total: Number(options.headers['X-Drill-Report-Total']),
        start: Number(options.headers['X-Drill-Source-Start']),
        end: Number(options.headers['X-Drill-Source-End']),
      });
      return { ok: true, json: async () => ({ id: `job-${posted.at(-1).index}`, status: 'running' }) };
    }
    const match = url.match(/\/api\/analyses\/job-(\d+)$/);
    if (match) return { ok: true, json: async () => ({
      status: 'succeeded',
      classification: pttepCls,
      result: { tables: [{ name: 'Document 1', rows: [{ path: 'Report', value: `Report ${match[1]}`, confidence: 0.9 }] }], truncated: false, warnings: false },
    }) };
    return { ok: true, json: async () => ({ status: 'running' }) };
  });
  vi.stubGlobal('fetch', fetch);
  await act(async () => { render(<App />); });
  await act(async () => { await Promise.resolve(); });
  fireEvent.change(screen.getByLabelText('Report PDF'), { target: { files: [new File(['%PDF-synthetic'], 'BG-1633.pdf', { type: 'application/pdf' })] } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Extract report' })); });
  for (let round = 0; round < 40; round += 1) {
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  }

  expect(posted).toHaveLength(31);
  for (const [offset, entry] of posted.entries()) {
    expect(entry.sha).toMatch(/^[0-9a-f]{64}$/);
    expect(entry.sha).toBe('0123456789abcdef'.repeat(4));
    expect(entry.name).toBe('BG-1633.pdf');
    expect(entry.index).toBe(offset + 1);
    expect(entry.total).toBe(31);
    expect(entry.start).toBe(offset * 2 + 1);
    expect(entry.end).toBe(offset * 2 + 2);
  }
});

test('detects a batch, analyzes with three-slot concurrency, tabs reports, and processes selected reports once', async () => {
  vi.useFakeTimers();
  const eligibleAssessment = {
    policyVersion: 1,
    status: 'drilling_evidence',
    reasonCodes: ['drilling_corroborated_by_daily_hours'],
    evidence: [{ fieldPath: 'Well', pageNumber: 1 }],
    fabricEligible: true,
  };
  const resultA = { tables: [{ name: 'Document 1', rows: [{ path: 'Well', value: 'Synthetic A', confidence: 0.9, sources: [{ pageNumber: 1, polygon: [0.1, 0.1, 0.4, 0.1, 0.4, 0.2, 0.1, 0.2], width: 8.5, height: 11, unit: 'inch' }] }] }], truncated: false, warnings: false };
  const resultB = { tables: [{ name: 'Document 1', rows: [{ path: 'Well', value: 'Synthetic B', confidence: 0.6, sources: [{ pageNumber: 1, polygon: [0.1, 0.1, 0.4, 0.1, 0.4, 0.2, 0.1, 0.2], width: 8.5, height: 11, unit: 'inch' }] }] }], truncated: false, warnings: false };
  const fetch = vi.fn(async (url, options) => {
    if (url === '/api/config') return { ok: true, json: async () => ({
      enabled: true, processingEnabled: true, maxBytes: 2 * 1024 * 1024, maxPages: 62,
      retentionMs: 45 * 60 * 1000, analysisConcurrency: 3,
    }) };
    if (url === '/api/analyses' && options?.method === 'POST') {
      const label = options.headers['X-Drill-Report-Label'];
      return { ok: true, json: async () => ({ id: label === 'Report%20A' ? 'job-a' : 'job-b', status: 'running' }) };
    }
    if (url === '/api/analyses/job-a') return { ok: true, json: async () => ({ status: 'succeeded', classification: pttepCls, result: resultA, drillHistory: eligibleAssessment }) };
    if (url === '/api/analyses/job-b') return { ok: true, json: async () => ({ status: 'succeeded', classification: pttepCls, result: resultB, drillHistory: eligibleAssessment }) };
    if (url === '/api/process') return { ok: true, json: async () => ({ status: 'succeeded' }) };
    return { ok: true, json: async () => ({ status: 'running' }) };
  });
  vi.stubGlobal('fetch', fetch);
  await act(async () => { render(<App />); });
  await act(async () => { await Promise.resolve(); });
  fireEvent.change(screen.getByLabelText('Report PDF'), { target: { files: [new File(['%PDF-bundle'], 'bundle.pdf', { type: 'application/pdf' })] } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Extract report' })); });
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });

  expect(screen.getByRole('heading', { name: 'Review results' })).toBeTruthy();
  expect(screen.getByRole('tablist', { name: 'Drill reports' })).toBeTruthy();
  expect(screen.getByRole('tab', { name: /Report A/ }).textContent).toContain('Drilling evidence');
  expect(screen.getByRole('tab', { name: /Report B/ }).textContent).toContain('Drilling evidence');
  expect(screen.getByRole('button', { name: /Well: Page 1 \(bundle p\. 1\)/ })).toBeTruthy();
  fireEvent.click(screen.getByRole('tab', { name: /Report B/ }));
  expect(screen.getByText('Synthetic B')).toBeTruthy();
  expect(screen.getByRole('button', { name: /Well: Page 1 \(bundle p\. 3\)/ })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Looks good' }));
  expect(screen.getByRole('heading', { name: 'Process reports' })).toBeTruthy();
  expect(screen.getByText('2 of 2 eligible selected')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
  expect(screen.getByText('0 of 2 eligible selected')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Select all' }));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Process', exact: true })); });
  expect(fetch.mock.calls.filter(([url]) => url === '/api/process')).toHaveLength(2);
  expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Complete' }));
  expect(screen.getByText('Report processed successfully')).toBeTruthy();
  expect(screen.getByText('Policy skips')).toBeTruthy();
  expect(screen.getByText('User-deselected')).toBeTruthy();
});

test('mixed batch selects only eligible reports, disables skipped/held checkboxes, and reports 5 exact Complete buckets', async () => {
  vi.useFakeTimers();
  const reports = [
    { startPage: 1, endPage: 2, label: 'Day 1 Drilling' },
    { startPage: 3, endPage: 4, label: 'Day 2 Rig Move' },
    { startPage: 5, endPage: 6, label: 'Day 3 Held No Date' },
    { startPage: 7, endPage: 8, label: 'Day 4 Deselected' },
  ];
  vi.mocked(detectPdfBoundaries).mockResolvedValueOnce({ reports, method: 'outline' });
  vi.mocked(splitPdfBundle).mockResolvedValueOnce(reports.map((report, index) => ({
    ...report,
    file: new File(['%PDF-synthetic'], `rep-${index + 1}.pdf`, { type: 'application/pdf' }),
  })));
  const makeRes = label => ({ tables: [{ name: 'Document 1', rows: [{ path: 'well_id', value: label, confidence: 0.9, sources: [] }] }], truncated: false, warnings: false });
  const assessments = {
    '1': { policyVersion: 1, status: 'drilling_evidence', reasonCodes: ['drilling_corroborated_by_daily_hours'], evidence: [], fabricEligible: true },
    '2': { policyVersion: 1, status: 'rig_move_only', reasonCodes: ['rig_move_only_confirmed'], evidence: [], fabricEligible: false },
    '3': { policyVersion: 1, status: 'drilling_evidence', reasonCodes: ['drilling_corroborated_by_daily_hours', 'missing_report_date'], evidence: [], fabricEligible: false },
    '4': { policyVersion: 1, status: 'drilling_evidence', reasonCodes: ['drilling_corroborated_by_daily_hours'], evidence: [], fabricEligible: true },
  };
  const fetch = vi.fn(async (url, options) => {
    if (url === '/api/config') return { ok: true, json: async () => ({
      enabled: true, processingEnabled: true, maxBytes: 2 * 1024 * 1024, maxPages: 62,
      retentionMs: 45 * 60 * 1000, analysisConcurrency: 3,
    }) };
    if (url === '/api/analyses' && options?.method === 'POST') {
      const idx = options.headers['X-Drill-Report-Index'];
      return { ok: true, json: async () => ({ id: `job-${idx}`, status: 'running' }) };
    }
    const match = url.match(/\/api\/analyses\/job-(\d+)$/);
    if (match) return { ok: true, json: async () => ({ status: 'succeeded', classification: pttepCls, result: makeRes(`Well-${match[1]}`), drillHistory: assessments[match[1]] }) };
    if (url === '/api/process') return { ok: true, json: async () => ({ status: 'succeeded' }) };
    return { ok: true, json: async () => ({ status: 'running' }) };
  });
  vi.stubGlobal('fetch', fetch);
  await act(async () => { render(<App />); });
  await act(async () => { await Promise.resolve(); });
  fireEvent.change(screen.getByLabelText('Report PDF'), { target: { files: [new File(['%PDF-mix'], 'mix.pdf', { type: 'application/pdf' })] } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Extract report' })); });
  for (let i = 0; i < 6; i += 1) await act(async () => { await vi.advanceTimersByTimeAsync(3000); });

  expect(screen.getByRole('tab', { name: /Day 2 Rig Move/ }).textContent).toContain('Skip: rig move only');
  expect(screen.getByRole('tab', { name: /Day 3 Held No Date/ }).textContent).toContain('Held: missing ID/date');
  fireEvent.click(screen.getByRole('tab', { name: /Day 3 Held No Date/ }));
  expect(screen.getByText(/Drilling evidence found — held: missing or unverified well ID or report date\./)).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: 'Looks good' }));
  expect(screen.getByText('2 of 2 eligible selected')).toBeTruthy();
  const checkboxes = screen.getAllByRole('checkbox');
  expect(checkboxes).toHaveLength(4);
  expect(checkboxes[0].checked).toBe(true);
  expect(checkboxes[0].disabled).toBe(false);
  expect(checkboxes[1].checked).toBe(false);
  expect(checkboxes[1].disabled).toBe(true);
  expect(checkboxes[2].checked).toBe(false);
  expect(checkboxes[2].disabled).toBe(true);
  expect(checkboxes[3].checked).toBe(true);
  expect(checkboxes[3].disabled).toBe(false);

  // Deselect Day 4 so only Day 1 is sent
  fireEvent.click(checkboxes[3]);
  expect(screen.getByText('1 of 2 eligible selected')).toBeTruthy();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Process', exact: true })); });
  const processCalls = fetch.mock.calls.filter(([url]) => url === '/api/process');
  expect(processCalls).toHaveLength(1);
  expect(JSON.parse(processCalls[0][1].body).analysisId).toBe('job-1');

  expect(screen.getByRole('heading', { name: 'Complete' })).toBeTruthy();
  const summary = document.querySelector('.completion-summary');
  const pairs = [...summary.querySelectorAll('div')].map(el => `${el.querySelector('span').textContent}:${el.querySelector('strong').textContent}`);
  expect(pairs).toEqual(['Saved:1', 'Declined:0', 'Policy skips:1', 'Held:1', 'User-deselected:1', 'Failed:0']);
});

test('all-held batch shows No reports eligible for Fabric, disables Process, and never calls /api/process', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn(async (url, options) => {
    if (url === '/api/config') return { ok: true, json: async () => ({
      enabled: true, processingEnabled: true, maxBytes: 2 * 1024 * 1024, maxPages: 62,
      retentionMs: 45 * 60 * 1000, analysisConcurrency: 3,
    }) };
    if (url === '/api/analyses' && options?.method === 'POST') return { ok: true, json: async () => ({ id: 'job-held', status: 'running' }) };
    if (url.startsWith('/api/analyses/')) return { ok: true, json: async () => ({
      status: 'succeeded',
      classification: pttepCls,
      result: { tables: [{ name: 'Document 1', rows: [{ path: 'rig', value: 'Rig 1', confidence: 0.9, sources: [] }] }], truncated: false, warnings: false },
      // Omitting drillHistory also must fail closed to held!
    }) };
    return { ok: true, json: async () => ({ status: 'running' }) };
  });
  vi.stubGlobal('fetch', fetch);
  await act(async () => { render(<App />); });
  await act(async () => { await Promise.resolve(); });
  fireEvent.change(screen.getByLabelText('Report PDF'), { target: { files: [new File(['%PDF-held'], 'held.pdf', { type: 'application/pdf' })] } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Extract report' })); });
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  // When server drillHistory is omitted (assessment_unavailable), Accept for Fabric must NOT be offered.
  expect(screen.queryByRole('button', { name: 'Accept for Fabric' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Looks good' }));
  expect(screen.getByText('No reports eligible for Fabric')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Process', exact: true }).disabled).toBe(true);
  expect(screen.getByRole('button', { name: 'Select all' }).disabled).toBe(true);
  expect(fetch.mock.calls.filter(([url]) => url === '/api/process')).toHaveLength(0);
});

test('server 422 report_not_eligible is treated as definitely not sent, not an uncertain write', async () => {
  vi.useFakeTimers();
  const eligible = { policyVersion: 1, status: 'drilling_evidence', reasonCodes: ['drilling_corroborated_by_daily_hours'], evidence: [], fabricEligible: true };
  const result = { tables: [{ name: 'Document 1', rows: [{ path: 'Well', value: 'Synthetic', confidence: 0.9, sources: [] }] }], truncated: false, warnings: false };
  vi.mocked(detectPdfBoundaries).mockResolvedValueOnce({ reports: [{ startPage: 1, endPage: 1, label: 'Report 1' }], method: 'single-page' });
  vi.mocked(splitPdfBundle).mockResolvedValueOnce([{ startPage: 1, endPage: 1, label: 'Report 1', file: new File(['%PDF-1'], 'r1.pdf', { type: 'application/pdf' }) }]);
  const fetch = vi.fn(async (url, options) => {
    if (url === '/api/config') return { ok: true, json: async () => ({
      enabled: true, processingEnabled: true, maxBytes: 2 * 1024 * 1024, maxPages: 62, retentionMs: 45 * 60 * 1000, analysisConcurrency: 3,
    }) };
    if (url === '/api/analyses' && options?.method === 'POST') return { ok: true, json: async () => ({ id: 'job-1', status: 'running' }) };
    if (url === '/api/analyses/job-1') return { ok: true, json: async () => ({ status: 'succeeded', classification: pttepCls, result, drillHistory: eligible }) };
    if (url === '/api/process') return { ok: false, status: 422, json: async () => ({ error: { code: 'report_not_eligible', message: 'This report is not eligible for Fabric publication.' } }) };
    return { ok: true, json: async () => ({ status: 'running' }) };
  });
  vi.stubGlobal('fetch', fetch);
  await act(async () => { render(<App />); });
  await act(async () => { await Promise.resolve(); });
  fireEvent.change(screen.getByLabelText('Report PDF'), { target: { files: [new File(['%PDF-1'], 'r1.pdf', { type: 'application/pdf' })] } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Extract report' })); });
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  fireEvent.click(screen.getByRole('button', { name: 'Looks good' }));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Process', exact: true })); });
  expect(screen.getByText('This report is not eligible for Fabric publication.')).toBeTruthy();
  expect(screen.queryByText(/report is quarantined/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  expect(screen.getAllByText('Held by policy').length).toBeGreaterThanOrEqual(1);
  expect(screen.queryByText(/Eligible for Fabric/)).toBeNull();
});

test('boundary detection failure fails closed before any report analysis POST', async () => {
  detectPdfBoundaries.mockRejectedValueOnce(new Error('Report boundaries could not be determined. Upload stopped.'));
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({
    enabled: true, processingEnabled: false, maxBytes: 2 * 1024 * 1024, maxPages: 62,
  }) });
  vi.stubGlobal('fetch', fetch);
  render(<App />);
  await waitFor(() => expect(screen.getByLabelText('Report PDF').disabled).toBe(false));
  fireEvent.change(screen.getByLabelText('Report PDF'), { target: { files: [new File(['%PDF-test'], 'unknown.pdf', { type: 'application/pdf' })] } });
  fireEvent.click(screen.getByRole('button', { name: 'Extract report' }));
  await waitFor(() => expect(fetch.mock.calls.filter(([url]) => url === '/api/analyses')).toHaveLength(0));
});

test('other reports are declined in Review with disabled Looks good and zero Fabric calls', async () => {
  vi.useFakeTimers();
  const reports = [
    { startPage: 1, endPage: 2, label: 'Unknown Memo 1' },
    { startPage: 3, endPage: 3, label: 'Unknown Memo 2' },
  ];
  vi.mocked(detectPdfBoundaries).mockResolvedValueOnce({ reports, method: 'outline' });
  vi.mocked(splitPdfBundle).mockResolvedValueOnce(reports.map((report, index) => ({
    ...report,
    file: new File(['%PDF-synthetic'], `blocked-${index + 1}.pdf`, { type: 'application/pdf' }),
  })));
  const fetch = vi.fn(async (url, options) => {
    if (url === '/api/config') return { ok: true, json: async () => ({
      enabled: true, processingEnabled: true, maxBytes: 2 * 1024 * 1024, maxPages: 62, retentionMs: 45 * 60 * 1000, analysisConcurrency: 3,
    }) };
    if (url === '/api/analyses' && options?.method === 'POST') {
      const idx = options.headers['X-Drill-Report-Index'];
      return { ok: true, json: async () => ({ id: `blk-${idx}`, status: 'running', stage: 'classifying' }) };
    }
    if (url.startsWith('/api/analyses/blk-')) return { ok: true, json: async () => ({ status: 'succeeded', classification: otherCls, result: null, drillHistory: null }) };
    return { ok: true, json: async () => ({ status: 'running' }) };
  });
  vi.stubGlobal('fetch', fetch);
  await act(async () => { render(<App />); });
  await act(async () => { await Promise.resolve(); });
  fireEvent.change(screen.getByLabelText('Report PDF'), { target: { files: [new File(['%PDF-other'], 'PTTEP-spoof-name.pdf', { type: 'application/pdf' })] } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Extract report' })); });
  for (let i = 0; i < 4; i += 1) await act(async () => { await vi.advanceTimersByTimeAsync(3000); });

  expect(screen.getByText('Review declined for all reports')).toBeTruthy();
  expect(screen.getByRole('tab', { name: /Unknown Memo 1/ }).textContent).toContain('Other');
  expect(screen.getByText('Other / unrecognized report — review declined')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Looks good' }).disabled).toBe(true);
  expect(fetch.mock.calls.filter(([url]) => url === '/api/process')).toHaveLength(0);
});

test('mixed PTTEP + KOC (eligible + rig-move) + other bundle lets eligible PTTEP and KOC through Process while declining other', async () => {
  vi.useFakeTimers();
  const reports = [
    { startPage: 1, endPage: 2, label: 'Report 1 PTTEP' },
    { startPage: 3, endPage: 4, label: 'Report 2 KOC Drilling' },
    { startPage: 5, endPage: 6, label: 'Report 3 KOC Rig Move' },
    { startPage: 7, endPage: 7, label: 'Report 4 Other' },
  ];
  vi.mocked(detectPdfBoundaries).mockResolvedValueOnce({ reports, method: 'outline' });
  vi.mocked(splitPdfBundle).mockResolvedValueOnce(reports.map((report, index) => ({
    ...report,
    file: new File(['%PDF-synthetic'], `mix-${index + 1}.pdf`, { type: 'application/pdf' }),
  })));
  const eligible = { policyVersion: 1, status: 'drilling_evidence', reasonCodes: ['drilling_corroborated_by_daily_hours'], evidence: [], fabricEligible: true };
  const rigMove = { policyVersion: 1, status: 'rig_move_only', reasonCodes: ['rig_move_only_confirmed'], evidence: [], fabricEligible: false };
  const pttepResult = { tables: [{ name: 'Document 1', rows: [{ path: 'well_id', value: 'SYN-PTTEP-1', confidence: 0.95, sources: [] }] }], truncated: false, warnings: false };
  const kocDrillResult = { tables: [{ name: 'Document 1', rows: [{ path: 'well_id', value: 'SYN-KOC-1', confidence: 0.95, sources: [] }] }], truncated: false, warnings: false };
  const kocMoveResult = { tables: [{ name: 'Document 1', rows: [{ path: 'well_id', value: 'SYN-KOC-M2', confidence: 0.95, sources: [] }] }], truncated: false, warnings: false };
  const fetch = vi.fn(async (url, options) => {
    if (url === '/api/config') return { ok: true, json: async () => ({
      enabled: true, processingEnabled: true, maxBytes: 2 * 1024 * 1024, maxPages: 62, retentionMs: 45 * 60 * 1000, analysisConcurrency: 3,
    }) };
    if (url === '/api/analyses' && options?.method === 'POST') {
      const idx = options.headers['X-Drill-Report-Index'];
      return { ok: true, json: async () => ({ id: `mix-${idx}`, status: 'running', stage: 'classifying' }) };
    }
    if (url === '/api/analyses/mix-1') return { ok: true, json: async () => ({ status: 'succeeded', classification: pttepCls, result: pttepResult, drillHistory: eligible }) };
    if (url === '/api/analyses/mix-2') return { ok: true, json: async () => ({ status: 'succeeded', classification: kocCls, result: kocDrillResult, drillHistory: eligible }) };
    if (url === '/api/analyses/mix-3') return { ok: true, json: async () => ({ status: 'succeeded', classification: kocCls, result: kocMoveResult, drillHistory: rigMove }) };
    if (url === '/api/analyses/mix-4') return { ok: true, json: async () => ({ status: 'succeeded', classification: otherCls, result: null, drillHistory: null }) };
    if (url === '/api/process') return { ok: true, json: async () => ({ status: 'succeeded' }) };
    return { ok: true, json: async () => ({ status: 'running' }) };
  });
  vi.stubGlobal('fetch', fetch);
  await act(async () => { render(<App />); });
  await act(async () => { await Promise.resolve(); });
  fireEvent.change(screen.getByLabelText('Report PDF'), { target: { files: [new File(['%PDF-mix'], 'mixed-types.pdf', { type: 'application/pdf' })] } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Extract report' })); });
  for (let i = 0; i < 6; i += 1) await act(async () => { await vi.advanceTimersByTimeAsync(3000); });

  expect(screen.getByText('Mixed report types detected')).toBeTruthy();
  expect(screen.getByRole('tab', { name: /Report 1 PTTEP/ }).textContent).toContain('PTTEP');
  expect(screen.getByRole('tab', { name: /Report 2 KOC Drilling/ }).textContent).toContain('KOC');
  expect(screen.getByRole('tab', { name: /Report 3 KOC Rig Move/ }).textContent).toContain('Skip: rig move only');
  expect(screen.getByRole('tab', { name: /Report 4 Other/ }).textContent).toContain('Other');
  fireEvent.click(screen.getByRole('tab', { name: /Report 2 KOC Drilling/ }));
  expect(screen.getByText('SYN-KOC-1')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Looks good' }));

  expect(screen.getByText('2 of 2 eligible selected')).toBeTruthy();
  const checkboxes = screen.getAllByRole('checkbox');
  expect(checkboxes).toHaveLength(4);
  expect(checkboxes[0].checked).toBe(true);
  expect(checkboxes[0].disabled).toBe(false);
  expect(checkboxes[1].checked).toBe(true);
  expect(checkboxes[1].disabled).toBe(false);
  expect(checkboxes[2].checked).toBe(false);
  expect(checkboxes[2].disabled).toBe(true);
  expect(checkboxes[3].checked).toBe(false);
  expect(checkboxes[3].disabled).toBe(true);

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Process', exact: true })); });
  const processCalls = fetch.mock.calls.filter(([url]) => url === '/api/process');
  expect(processCalls).toHaveLength(2);
  expect(processCalls.map(call => JSON.parse(call[1].body).analysisId)).toEqual(['mix-1', 'mix-2']);

  const summary = document.querySelector('.completion-summary');
  const pairs = [...summary.querySelectorAll('div')].map(el => `${el.querySelector('span').textContent}:${el.querySelector('strong').textContent}`);
  expect(pairs).toEqual(['Saved:2', 'Declined:1', 'Policy skips:1', 'Held:0', 'User-deselected:0', 'Failed:0']);
});

test('missing server classification fails closed as declined and never guesses PTTEP', async () => {
  vi.useFakeTimers();
  vi.mocked(detectPdfBoundaries).mockResolvedValueOnce({ reports: [{ startPage: 1, endPage: 1, label: 'Unverified 1' }], method: 'single-page' });
  vi.mocked(splitPdfBundle).mockResolvedValueOnce([{ startPage: 1, endPage: 1, label: 'Unverified 1', file: new File(['%PDF-1'], 'r1.pdf', { type: 'application/pdf' }) }]);
  const fetch = vi.fn(async (url, options) => {
    if (url === '/api/config') return { ok: true, json: async () => ({
      enabled: true, processingEnabled: true, maxBytes: 2 * 1024 * 1024, maxPages: 62, retentionMs: 45 * 60 * 1000, analysisConcurrency: 3,
    }) };
    if (url === '/api/analyses' && options?.method === 'POST') return { ok: true, json: async () => ({ id: 'unv-1', status: 'running' }) };
    if (url === '/api/analyses/unv-1') return { ok: true, json: async () => ({
      status: 'succeeded',
      result: { tables: [{ name: 'Document 1', rows: [{ path: 'well_id', value: 'SYN', confidence: 0.9, sources: [] }] }], truncated: false, warnings: false },
    }) };
    return { ok: true, json: async () => ({ status: 'running' }) };
  });
  vi.stubGlobal('fetch', fetch);
  await act(async () => { render(<App />); });
  await act(async () => { await Promise.resolve(); });
  fireEvent.change(screen.getByLabelText('Report PDF'), { target: { files: [new File(['%PDF-1'], 'r1.pdf', { type: 'application/pdf' })] } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Extract report' })); });
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(screen.getByText('Classification unavailable — review declined')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Looks good' }).disabled).toBe(true);
});

test('pdf_validation_timeout on upload is retryable and recovers on Retry', async () => {
  vi.useFakeTimers();
  vi.mocked(detectPdfBoundaries).mockResolvedValueOnce({ reports: [{ startPage: 1, endPage: 1, label: 'Retryable Report' }], method: 'single-page' });
  vi.mocked(splitPdfBundle).mockResolvedValueOnce([{ startPage: 1, endPage: 1, label: 'Retryable Report', file: new File(['%PDF-1'], 'r1.pdf', { type: 'application/pdf' }) }]);
  let attempts = 0;
  const fetch = vi.fn(async (url, options) => {
    if (url === '/api/config') return { ok: true, json: async () => ({
      enabled: true, processingEnabled: true, maxBytes: 2 * 1024 * 1024, maxPages: 62, retentionMs: 45 * 60 * 1000, analysisConcurrency: 3,
    }) };
    if (url === '/api/analyses' && options?.method === 'POST') {
      attempts += 1;
      if (attempts === 1) {
        return { ok: false, status: 503, json: async () => ({ error: { code: 'pdf_validation_timeout', message: 'PDF validation timed out. The service may be busy; please try again later.' } }) };
      }
      return { ok: true, json: async () => ({ id: 'retry-job-1', status: 'running', stage: 'classifying' }) };
    }
    if (url === '/api/analyses/retry-job-1') return { ok: true, json: async () => ({
      status: 'succeeded',
      classification: pttepCls,
      result: { tables: [{ name: 'Document 1', rows: [{ path: 'well_id', value: 'SYN-RETRY-1', confidence: 0.95, sources: [] }] }], truncated: false, warnings: false },
      drillHistory: { policyVersion: 1, status: 'drilling_evidence', reasonCodes: ['drilling_corroborated_by_daily_hours'], evidence: [], fabricEligible: true },
    }) };
    return { ok: true, json: async () => ({ status: 'running' }) };
  });
  vi.stubGlobal('fetch', fetch);
  await act(async () => { render(<App />); });
  await act(async () => { await Promise.resolve(); });
  fireEvent.change(screen.getByLabelText('Report PDF'), { target: { files: [new File(['%PDF-1'], 'r1.pdf', { type: 'application/pdf' })] } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Extract report' })); });

  const retryButton = screen.getByRole('button', { name: 'Retry' });
  expect(retryButton).toBeTruthy();
  await act(async () => { fireEvent.click(retryButton); });
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(screen.getByRole('heading', { name: 'Review results' })).toBeTruthy();
  expect(screen.getByText('SYN-RETRY-1')).toBeTruthy();
  expect(attempts).toBe(2);
});

test('annotates specific decline reasons in Step 1 progress, Step 2 tabs & review, and Step 3 Process list', async () => {
  vi.useFakeTimers();
  const reports = [
    { startPage: 1, endPage: 2, label: 'Report 1 Unverified KOC' },
    { startPage: 3, endPage: 4, label: 'Report 2 Conflict' },
    { startPage: 5, endPage: 6, label: 'Report 3 Valid PTTEP' },
  ];
  vi.mocked(detectPdfBoundaries).mockResolvedValueOnce({ reports, method: 'outline' });
  vi.mocked(splitPdfBundle).mockResolvedValueOnce(reports.map((report, index) => ({
    ...report,
    file: new File(['%PDF-synthetic'], `dec-${index + 1}.pdf`, { type: 'application/pdf' }),
  })));
  let pttepPolls = 0;
  const eligible = { policyVersion: 1, status: 'drilling_evidence', reasonCodes: ['drilling_corroborated_by_daily_hours'], evidence: [], fabricEligible: true };
  const pttepResult = { tables: [{ name: 'Document 1', rows: [{ path: 'well_id', value: 'SYN-PTTEP-9', confidence: 0.95, sources: [] }] }], truncated: false, warnings: false };
  const fetch = vi.fn(async (url, options) => {
    if (url === '/api/config') return { ok: true, json: async () => ({
      enabled: true, processingEnabled: true, maxBytes: 2 * 1024 * 1024, maxPages: 62, retentionMs: 45 * 60 * 1000, analysisConcurrency: 3,
    }) };
    if (url === '/api/analyses' && options?.method === 'POST') {
      const idx = options.headers['X-Drill-Report-Index'];
      return { ok: true, json: async () => ({ id: `dec-${idx}`, status: 'running', stage: 'classifying' }) };
    }
    if (url === '/api/analyses/dec-1') return { ok: true, json: async () => ({
      status: 'succeeded',
      classification: { ...otherCls, reasonCode: 'unverified_koc_structure', structureVerified: false },
      result: null, drillHistory: null,
    }) };
    if (url === '/api/analyses/dec-2') return { ok: true, json: async () => ({
      status: 'succeeded',
      classification: { ...otherCls, reasonCode: 'conflicting_layout', structureVerified: false },
      result: null, drillHistory: null,
    }) };
    if (url === '/api/analyses/dec-3') {
      pttepPolls += 1;
      if (pttepPolls === 1) return { ok: true, json: async () => ({ status: 'running', stage: 'extracting', classification: pttepCls }) };
      return { ok: true, json: async () => ({ status: 'succeeded', classification: pttepCls, result: pttepResult, drillHistory: eligible }) };
    }
    return { ok: true, json: async () => ({ status: 'running' }) };
  });
  vi.stubGlobal('fetch', fetch);
  await act(async () => { render(<App />); });
  await act(async () => { await Promise.resolve(); });
  fireEvent.change(screen.getByLabelText('Report PDF'), { target: { files: [new File(['%PDF-dec'], 'declines.pdf', { type: 'application/pdf' })] } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Extract report' })); });

  // After first poll: Reports 1 & 2 are declined while Report 3 is still extracting on Step 1
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(screen.getByText(/Decline reason: KOC layout not verified/)).toBeTruthy();
  expect(screen.getByText(/Decline reason: Conflicting KOC\/PTTEP layout/)).toBeTruthy();

  // After second poll: Step 2 Review shows short decline reasons on tabs and full reason in DeclinedReview
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(screen.getByRole('tab', { name: /Report 1 Unverified KOC/ }).textContent).toContain('Declined: KOC layout not verified');
  expect(screen.getByRole('tab', { name: /Report 2 Conflict/ }).textContent).toContain('Declined: Conflicting KOC/PTTEP layout');
  expect(screen.getByText('Decline reason:')).toBeTruthy();
  expect(screen.getByText(/declined during document classification before field extraction/i)).toBeTruthy();

  // Advance to Step 3 Process: declined rows show both concise badge and full summary
  fireEvent.click(screen.getByRole('button', { name: 'Looks good' }));
  expect(screen.getByText('Declined: KOC layout not verified')).toBeTruthy();
  expect(screen.getByText('Declined: Conflicting KOC/PTTEP layout')).toBeTruthy();
  expect(screen.getByText(/source document layout could not be verified as a KOC daily drilling report/i)).toBeTruthy();
  expect(screen.getByText(/conflicting KOC and PTTEP layout cues were detected/i)).toBeTruthy();
});

test('reviewer can explicitly accept a held needs_review report for Fabric with optional note while rig_move_only stays non-overridable', async () => {
  vi.useFakeTimers();
  const reports = [
    { startPage: 1, endPage: 2, label: 'Report 1 Needs Review' },
    { startPage: 3, endPage: 4, label: 'Report 2 Rig Move' },
  ];
  vi.mocked(detectPdfBoundaries).mockResolvedValueOnce({ reports, method: 'outline' });
  vi.mocked(splitPdfBundle).mockResolvedValueOnce(reports.map((report, index) => ({
    ...report,
    file: new File(['%PDF-synthetic'], `ovr-${index + 1}.pdf`, { type: 'application/pdf' }),
  })));
  const holdAssessment = { policyVersion: 1, status: 'needs_review', reasonCodes: ['non_drilling_activity_requires_review'], evidence: [], fabricEligible: false };
  const moveAssessment = { policyVersion: 1, status: 'rig_move_only', reasonCodes: ['rig_move_only_confirmed'], evidence: [], fabricEligible: false };
  const makeRes = well => ({ tables: [{ name: 'Document 1', rows: [{ path: 'well_id', value: well, confidence: 0.95, sources: [] }] }], truncated: false, warnings: false });
  const fetch = vi.fn(async (url, options) => {
    if (url === '/api/config') return { ok: true, json: async () => ({
      enabled: true, processingEnabled: true, maxBytes: 2 * 1024 * 1024, maxPages: 62, retentionMs: 45 * 60 * 1000, analysisConcurrency: 3,
    }) };
    if (url === '/api/analyses' && options?.method === 'POST') {
      const idx = options.headers['X-Drill-Report-Index'];
      return { ok: true, json: async () => ({ id: `ovr-${idx}`, status: 'running', stage: 'classifying' }) };
    }
    if (url === '/api/analyses/ovr-1') return { ok: true, json: async () => ({ status: 'succeeded', classification: kocCls, result: makeRes('SYN-KOC-HOLD'), drillHistory: holdAssessment }) };
    if (url === '/api/analyses/ovr-2') return { ok: true, json: async () => ({ status: 'succeeded', classification: kocCls, result: makeRes('SYN-KOC-MOVE'), drillHistory: moveAssessment }) };
    if (url === '/api/process') return { ok: true, json: async () => ({ status: 'succeeded' }) };
    return { ok: true, json: async () => ({ status: 'running' }) };
  });
  vi.stubGlobal('fetch', fetch);
  await act(async () => { render(<App />); });
  await act(async () => { await Promise.resolve(); });
  fireEvent.change(screen.getByLabelText('Report PDF'), { target: { files: [new File(['%PDF-ovr'], 'override.pdf', { type: 'application/pdf' })] } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Extract report' })); });
  for (let i = 0; i < 4; i += 1) await act(async () => { await vi.advanceTimersByTimeAsync(3000); });

  // Report 1 (needs_review) is NOT accepted by default, shows Accept for Fabric button
  expect(screen.getByRole('tab', { name: /Report 1 Needs Review/ }).textContent).toContain('Needs review');
  fireEvent.change(screen.getByLabelText(/Optional reviewer note/), { target: { value: 'Verified drilling log in PDF' } });
  fireEvent.click(screen.getByRole('button', { name: 'Accept for Fabric' }));
  expect(screen.getByRole('button', { name: 'Undo acceptance' })).toBeTruthy();
  expect(screen.getByRole('tab', { name: /Report 1 Needs Review/ }).textContent).toContain('Accepted (override)');

  // Report 2 (rig_move_only) has NO Accept for Fabric override button
  fireEvent.click(screen.getByRole('tab', { name: /Report 2 Rig Move/ }));
  expect(screen.queryByRole('button', { name: 'Accept for Fabric' })).toBeNull();

  // Step 3 Process: Report 1 is pre-selected & badged Accepted (override) alongside Needs review; Report 2 is disabled
  fireEvent.click(screen.getByRole('button', { name: 'Looks good' }));
  expect(screen.getByText('1 of 1 eligible selected')).toBeTruthy();
  expect(screen.getByText('Accepted (override)')).toBeTruthy();
  expect(screen.getByText(/Reviewer note: Verified drilling log in PDF/)).toBeTruthy();
  const checkboxes = screen.getAllByRole('checkbox');
  expect(checkboxes[0].checked).toBe(true);
  expect(checkboxes[0].disabled).toBe(false);
  expect(checkboxes[1].checked).toBe(false);
  expect(checkboxes[1].disabled).toBe(true);

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Process', exact: true })); });
  const processCalls = fetch.mock.calls.filter(([url]) => url === '/api/process');
  expect(processCalls).toHaveLength(1);
  const posted = JSON.parse(processCalls[0][1].body);
  expect(posted.analysisId).toBe('ovr-1');
  expect(posted.allowNeedsReviewOverride).toBe(true);
  expect(posted.overrideNote).toBe('Verified drilling log in PDF');

  // Step 4 Complete shows Saved:1 and reviewer approval provenance note
  expect(screen.getByText(/1 of 1 saved report included explicit reviewer approval/i)).toBeTruthy();
});
