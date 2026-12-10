import React from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App, Results, confidenceLabel } from './App.jsx';
vi.mock('./DocumentViewer.jsx', () => ({
  DocumentViewer: ({ file }) => <section aria-label="Original PDF">{file.name}</section>,
}));

beforeEach(() => { vi.spyOn(window, 'scrollTo').mockImplementation(() => {}); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });

test('expands nested object/array groups, preserves confidence, escapes values and retains nested expansion', () => {
  render(<Results result={{ tables: [{ name: 'Document 1', rows: [
    { path: 'Report', value: 'Object', confidence: 0.95 },
    { path: 'Report.Well', value: 'Synthetic Well', confidence: 0 },
    { path: 'Report.Runs', value: '2 items', confidence: null },
    { path: 'Report.Runs[1]', value: 'Object', confidence: 0.8 },
    { path: 'Report.Runs[1].Note', value: '<script>unsafe</script>', confidence: null },
    { path: 'Report.Runs[2]', value: 'Object', confidence: null },
    { path: 'Report.Runs[2].Note', value: 'Test', confidence: 0.1 },
  ] }], truncated: true }} />);
  expect(screen.queryByText('Synthetic Well')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Expand Report' }));
  expect(screen.getByText('Synthetic Well')).toBeTruthy();
  expect(screen.getByText('0%')).toBeTruthy();
  expect(screen.getByText('Unavailable')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Expand Report.Runs' }));
  expect(screen.getByText('Item 1')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Expand Report.Runs[1]' }));
  expect(screen.getByRole('button', { name: 'Collapse Report.Runs[1]' }).getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByText('<script>unsafe</script>')).toBeTruthy();
  expect(document.querySelector('script')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Collapse Report.Runs' }));
  expect(screen.queryByText('<script>unsafe</script>')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Expand Report.Runs' }));
  expect(screen.getByText('<script>unsafe</script>')).toBeTruthy();
  expect(screen.getByRole('alert').textContent).toContain('not a complete report');
  expect(screen.queryByRole('button', { name: 'Process' })).toBeNull();
  expect(confidenceLabel(0.93456)).toBe('93.46%');
  expect(confidenceLabel(undefined)).toBe('Unavailable');
});

test('keeps expansion independent across documents with the same field paths', () => {
  render(<Results result={{ tables: ['First', 'Second'].map(name => ({ name, rows: [
    { path: 'Report', value: 'Object', confidence: null },
    { path: 'Report.Name', value: `${name} value`, confidence: null },
  ] })) }} />);
  fireEvent.click(within(screen.getByRole('region', { name: 'First extracted fields' })).getByRole('button', { name: 'Expand Report' }));
  expect(screen.getByText('First value')).toBeTruthy();
  expect(screen.queryByText('Second value')).toBeNull();
  expect(within(screen.getByRole('region', { name: 'Second extracted fields' })).getByRole('button', { name: 'Expand Report' }).getAttribute('aria-expanded')).toBe('false');
});

test('rejects an oversized local file without uploading', async () => {
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ enabled: true, maxBytes: 2, maxPages: 10 }) });
  vi.stubGlobal('fetch', fetch);
  render(<App />);
  await waitFor(() => expect(screen.getByLabelText('Report PDF').disabled).toBe(false));
  fireEvent.change(screen.getByLabelText('Report PDF'), { target: { files: [new File(['too big'], 'report.pdf', { type: 'application/pdf' })] } });
  fireEvent.click(screen.getByRole('button', { name: 'Extract report' }));
  expect((await screen.findByRole('alert')).textContent).toContain('at most 2 MiB');
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('heading', { name: 'Review results' })).toBeNull();
});

test('shows real busy phases, blocks duplicate uploads and keeps processing disabled without configuration', async () => {
  vi.useFakeTimers();
  let acceptUpload;
  const upload = new Promise(resolve => { acceptUpload = resolve; });
  const file = new File(['%PDF-test'], 'synthetic é #%.pdf', { type: 'application/pdf' });
  const fetch = vi.fn()
    .mockResolvedValueOnce({ ok: true, json: async () => ({ enabled: true, maxBytes: 2 * 1024 * 1024, maxPages: 10 }) })
    .mockReturnValueOnce(upload)
    .mockResolvedValueOnce({ ok: true, json: async () => ({ status: 'running' }) })
    .mockResolvedValueOnce({ ok: true, json: async () => ({ status: 'succeeded', result: {
      tables: [{ name: 'Document 1', rows: [{ path: 'Well', value: 'Synthetic Well', confidence: 0.9 }] }],
    } }) });
  vi.stubGlobal('fetch', fetch);
  await act(async () => { render(<App />); });
  fireEvent.change(screen.getByLabelText('Report PDF'), { target: { files: [file] } });
  await act(async () => {
    fireEvent.submit(screen.getByRole('form', { name: 'Upload drill report' }));
    fireEvent.submit(screen.getByRole('form', { name: 'Upload drill report' }));
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(screen.getByRole('status').textContent).toContain('Uploading and validating');
  expect(screen.getByLabelText('Report PDF').disabled).toBe(true);
  expect(screen.getByRole('button', { name: 'Uploading PDF...' }).disabled).toBe(true);
  await act(async () => { acceptUpload({ ok: true, json: async () => ({ id: 'opaque-test-job', status: 'running' }) }); });
  expect(screen.getByRole('status').textContent).toContain('extracting fields');
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(screen.getByRole('button', { name: 'Extracting report...' }).disabled).toBe(true);
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(fetch.mock.calls[1][0]).toBe('/api/analyses');
  expect(fetch.mock.calls[1][1].body).toBe(file);
  expect(fetch.mock.calls[1][1].headers['Content-Type']).toBe('application/pdf');
  expect(fetch.mock.calls[1][1].headers['X-Drill-File-Name']).toBe('synthetic%20%C3%A9%20%23%25.pdf');
  expect(fetch.mock.calls[2][0]).toBe('/api/analyses/opaque-test-job');
  expect(screen.getByText('Synthetic Well')).toBeTruthy();
  expect(screen.queryByRole('heading', { name: 'Choose a drill report' })).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Review results' }));
  expect(window.scrollTo).toHaveBeenCalledWith({ top: 0, behavior: 'auto' });
  expect(screen.queryByRole('button', { name: 'Process' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Looks good' }));
  expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Process report' }));
  expect(screen.getByRole('button', { name: 'Process' }).disabled).toBe(true);
  expect(screen.getByText(/Fabric processing is not configured/)).toBeTruthy();
  expect(screen.getByText('Synthetic Well')).toBeTruthy();
  expect(screen.queryByRole('region', { name: 'Original PDF' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Back to review' }));
  expect(screen.getByText('Synthetic Well')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Choose another report' }));
  expect(screen.getByLabelText('Report PDF').value).toBe('');
  expect(screen.getByRole('button', { name: 'Extract report' }).disabled).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(4);
});

async function openProcess(processResponse, { configured = true } = {}) {
  vi.useFakeTimers();
  const result = { tables: [{ name: 'Document 1', rows: [
    { path: 'Well', value: 'Synthetic Well', confidence: 0 },
    { path: 'Runs[1].Depth', value: '1000 ft', confidence: null },
  ] }], warnings: false, truncated: false };
  const fetch = vi.fn(async (url, options) => {
    if (url === '/api/config') return { ok: true, json: async () => ({
      enabled: true, processingEnabled: configured, maxBytes: 100, maxPages: 10,
    }) };
    if (url === '/api/process') return processResponse(options);
    if (options?.method === 'POST') return { ok: true, json: async () => ({ id: 'existing-analysis', status: 'running' }) };
    return { ok: true, json: async () => ({ status: 'succeeded', result }) };
  });
  vi.stubGlobal('fetch', fetch);
  await act(async () => { render(<App />); });
  fireEvent.change(screen.getByLabelText('Report PDF'), { target: { files: [new File(['%PDF-test'], 'synthetic.pdf')] } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Extract report' })); });
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  fireEvent.click(screen.getByRole('button', { name: 'Looks good' }));
  return { fetch, result };
}

test('processes the complete extracted payload once, shows accessible busy state, completes and resets', async () => {
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const { fetch, result } = await openProcess(() => pending);
  const button = screen.getByRole('button', { name: 'Process', exact: true });
  expect(button.disabled).toBe(false);
  await act(async () => { fireEvent.click(button); fireEvent.click(button); });
  const calls = fetch.mock.calls.filter(([url]) => url === '/api/process');
  expect(calls).toHaveLength(1);
  expect(calls[0][1].headers).toEqual({ 'Content-Type': 'application/json', 'X-Drill-Process': '1' });
  expect(JSON.parse(calls[0][1].body)).toEqual({ analysisId: 'existing-analysis', data: result });
  expect(screen.getByRole('button', { name: 'Processing...' }).disabled).toBe(true);
  expect(screen.getByRole('button', { name: 'Back to review' }).disabled).toBe(true);
  expect(screen.getByRole('button', { name: 'Choose another report' }).disabled).toBe(true);
  expect(screen.getByRole('status').textContent).toContain('Sending the extracted data to Fabric');
  expect(screen.queryByRole('heading', { name: 'Complete' })).toBeNull();
  await act(async () => { finish({ ok: true, json: async () => ({ status: 'succeeded' }) }); });
  expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Complete' }));
  expect(screen.getByText('Report processed successfully')).toBeTruthy();
  expect(screen.getByRole('list', { name: 'Report steps' }).children).toHaveLength(4);
  fireEvent.click(screen.getByRole('button', { name: 'Process another document' }));
  expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Choose a drill report' }));
  expect(screen.getByLabelText('Report PDF').value).toBe('');
  expect(screen.queryByText('Synthetic Well')).toBeNull();
  expect(screen.getByRole('button', { name: 'Extract report' }).disabled).toBe(true);
});

test('shows processing errors without advancing or automatically retrying', async () => {
  const { fetch } = await openProcess(async () => ({ ok: false, json: async () => ({
    error: { code: 'fabric_unavailable', message: 'Fabric processing is not configured.' },
  }) }));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Process', exact: true })); });
  expect(screen.getByRole('alert').textContent).toContain('not configured');
  expect(screen.getByRole('heading', { name: 'Process report' })).toBeTruthy();
  expect(screen.queryByRole('heading', { name: 'Complete' })).toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
  expect(fetch.mock.calls.filter(([url]) => url === '/api/process')).toHaveLength(1);
});

test('quarantines uncertain browser submission without automatic or manual duplicate processing', async () => {
  const { fetch } = await openProcess(async () => { throw new TypeError('Network interrupted'); });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Process', exact: true })); });
  expect(screen.getByRole('alert').textContent).toContain('Do not resubmit');
  expect(screen.getByRole('button', { name: 'Process', exact: true }).disabled).toBe(true);
  expect(screen.queryByRole('heading', { name: 'Complete' })).toBeNull();
  expect(fetch.mock.calls.filter(([url]) => url === '/api/process')).toHaveLength(1);
});

test('does not complete when the processing response does not confirm success', async () => {
  await openProcess(async () => ({ ok: true, json: async () => ({ status: 'running' }) }));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Process', exact: true })); });
  expect(screen.getByRole('alert').textContent).toContain('did not confirm');
  expect(screen.getByRole('button', { name: 'Process', exact: true }).disabled).toBe(true);
  expect(screen.queryByRole('heading', { name: 'Complete' })).toBeNull();
});

test('does not permit a duplicate write when the processing acknowledgement is unreadable', async () => {
  const { fetch } = await openProcess(async () => ({ ok: true, json: async () => { throw new SyntaxError('Unreadable response'); } }));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Process', exact: true })); });
  expect(screen.getByRole('alert').textContent).toContain('Do not resubmit');
  expect(screen.getByRole('button', { name: 'Process', exact: true }).disabled).toBe(true);
  expect(screen.queryByRole('heading', { name: 'Complete' })).toBeNull();
  expect(fetch.mock.calls.filter(([url]) => url === '/api/process')).toHaveLength(1);
});

test('leaves the busy state on analysis failure without advancing or automatically retrying', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn()
    .mockResolvedValueOnce({ ok: true, json: async () => ({ enabled: true, maxBytes: 100, maxPages: 10 }) })
    .mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'test-job', status: 'running' }) })
    .mockResolvedValueOnce({ ok: true, json: async () => ({ status: 'failed', error: { message: 'The analyzer could not extract this report.' } }) });
  vi.stubGlobal('fetch', fetch);
  await act(async () => { render(<App />); });
  fireEvent.change(screen.getByLabelText('Report PDF'), { target: { files: [new File(['%PDF-test'], 'report.pdf')] } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Extract report' })); });
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(screen.getByRole('alert').textContent).toContain('could not extract');
  expect(screen.getByRole('button', { name: 'Extract report' }).disabled).toBe(false);
  expect(screen.getByLabelText('Report PDF').disabled).toBe(false);
  expect(screen.queryByRole('heading', { name: 'Review results' })).toBeNull();
  expect(document.querySelector('.busy-panel')).toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(9000); });
  expect(fetch).toHaveBeenCalledTimes(3);
});

test('keeps polling the same job beyond six minutes and reviews a recovered result without another POST', async () => {
  vi.useFakeTimers();
  const started = Date.now();
  const fetch = vi.fn(async (url, options) => {
    if (url === '/api/config') return { ok: true, json: async () => ({ enabled: true, maxBytes: 100, maxPages: 10 }) };
    if (options?.method === 'POST') return { ok: true, json: async () => ({ id: 'existing-job', status: 'running' }) };
    expect(url).toBe('/api/analyses/existing-job');
    return { ok: true, json: async () => Date.now() - started > 7 * 60_000
      ? { status: 'succeeded', result: { tables: [] } }
      : { status: Date.now() - started > 6 * 60_000 ? 'recovering' : 'running' } };
  });
  vi.stubGlobal('fetch', fetch);
  await act(async () => { render(<App />); });
  fireEvent.change(screen.getByLabelText('Report PDF'), { target: { files: [new File(['%PDF-test'], 'report.pdf')] } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Extract report' })); });
  await act(async () => { await vi.advanceTimersByTimeAsync(6.5 * 60_000); });
  expect(screen.getByRole('status').textContent).toContain('Checking the same operation');
  expect(screen.getByRole('button', { name: 'Extracting report...' }).disabled).toBe(true);
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(screen.getByRole('heading', { name: 'Review results' })).toBeTruthy();
  expect(fetch.mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(1);
});

test('refreshes upload availability after server recovery without resubmitting a file', async () => {
  vi.useFakeTimers();
  let recovered = false;
  const fetch = vi.fn(async url => {
    expect(url).toBe('/api/config');
    return { ok: true, json: async () => ({
      enabled: recovered, uploads: recovered ? 'ready' : 'recovering', maxBytes: 100, maxPages: 10,
    }) };
  });
  vi.stubGlobal('fetch', fetch);
  await act(async () => { render(<App />); });
  expect(screen.getByLabelText('Report PDF').disabled).toBe(true);
  expect(screen.getByRole('status').textContent).toContain('reopen automatically');
  recovered = true;
  await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
  expect(screen.getByLabelText('Report PDF').disabled).toBe(false);
  expect(fetch).toHaveBeenCalledTimes(2);
});
