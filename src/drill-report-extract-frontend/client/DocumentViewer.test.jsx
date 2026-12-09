import React from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { DocumentViewer } from './DocumentViewer.jsx';
import { loadLocalPdf } from './pdf-loader.mjs';
import { overlayPoints, renderSize } from './pdf-geometry.mjs';

vi.mock('./pdf-loader.mjs', () => ({ AnnotationMode: { DISABLE: 0 }, loadLocalPdf: vi.fn() }));
const source = { pageNumber: 2, polygon: [.1, .2, .4, .2, .4, .3, .1, .3], width: 8.5, height: 11, unit: 'inch' };
const regions = [{ id: '0-0', path: 'Well', source, regionIndex: 0 }];
function makePage(overrides = {}) {
  const page = {
    rotate: 0, userUnit: 1, view: [0, 0, 612, 792],
    getViewport: vi.fn(({ scale, rotation = 0 }) => ({
      width: (rotation % 180 ? 792 : 612) * scale,
      height: (rotation % 180 ? 612 : 792) * scale,
    })),
    render: vi.fn(() => ({ promise: Promise.resolve(), cancel: vi.fn() })),
    ...overrides,
  };
  return page;
}
let task;
let pdf;
let page;
let file;
beforeEach(() => {
  page = makePage();
  pdf = { numPages: 3, getPage: vi.fn().mockResolvedValue(page) };
  task = { promise: Promise.resolve(pdf), destroy: vi.fn() };
  vi.mocked(loadLocalPdf).mockReturnValue(task);
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() });
  file = new File(['%PDF synthetic'], 'synthetic.pdf', { type: 'application/pdf' });
  file.arrayBuffer = vi.fn().mockResolvedValue(new ArrayBuffer(16));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.clearAllMocks(); vi.useRealTimers(); });

test('maps documented top-left coordinates consistently through quarter-turns, zoom and DPR bounds', () => {
  expect(overlayPoints(source, page, 0)).toBe('100,200 400,200 400,300 100,300');
  expect(overlayPoints(source, page, 90)).toBe('800,100 800,400 700,400 700,100');
  expect(overlayPoints(source, page, 180)).toBe('900,800 600,800 600,700 900,700');
  const points270 = overlayPoints(source, page, 270).split(' ').flatMap(pair => pair.split(',').map(Number));
  [200, 900, 200, 600, 300, 600, 300, 900].forEach((value, i) => expect(points270[i]).toBeCloseTo(value));
  const { viewport, outputScale } = renderSize(page, 10000, 2, 90, 4);
  expect(viewport.width).toBeLessThanOrEqual(2400);
  expect(viewport.height).toBeLessThanOrEqual(3200);
  expect(Math.floor(viewport.width * outputScale) * Math.floor(viewport.height * outputScale)).toBeLessThanOrEqual(8_000_000);
});

test('suppresses uncertain PDF box, unit, native rotation or page-size mappings instead of guessing', () => {
  for (const overrides of [{ rotate: 90 }, { rotate: 180 }, { userUnit: 2 }, { view: [10, 0, 622, 792] }]) {
    expect(overlayPoints(source, makePage(overrides), 0)).toBeNull();
  }
  expect(overlayPoints({ ...source, width: 9 }, page, 0)).toBeNull();
  expect(overlayPoints({ ...source, unit: 'pixel' }, page, 0)).toBeNull();
});

test('renders selected multipage sources, updates zoom and rotation and destroys its local loading task', async () => {
  const view = render(<DocumentViewer file={file} regions={regions} selection={null} />);
  await screen.findByRole('img', { name: /Original PDF page 1/ });
  expect(document.querySelectorAll('polygon').length).toBe(0);
  view.rerender(<DocumentViewer file={file} regions={regions} selection={regions[0]} />);
  await screen.findByRole('img', { name: /Original PDF page 2/ });
  await waitFor(() => expect(document.querySelectorAll('polygon').length).toBe(1));
  expect(document.querySelector('polygon').getAttribute('points')).toBe('100,200 400,200 400,300 100,300');
  fireEvent.change(screen.getByRole('combobox', { name: 'PDF zoom' }), { target: { value: '2' } });
  await waitFor(() => expect(page.getViewport).toHaveBeenCalledWith(expect.objectContaining({ rotation: 0 })));
  fireEvent.click(screen.getByRole('button', { name: 'Rotate PDF clockwise' }));
  await waitFor(() => expect(document.querySelector('polygon')?.getAttribute('points')).toBe('800,100 800,400 700,400 700,100'));
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
  await screen.findByRole('img', { name: /Original PDF page 3/ });
  expect(document.querySelectorAll('polygon').length).toBe(0);
  view.unmount();
  expect(task.destroy).toHaveBeenCalled();
});

test('keeps extracted-field workflow usable with explicit preview failures, timeout cleanup and stale-load cancellation', async () => {
  vi.useFakeTimers();
  task.promise = new Promise(() => {});
  const view = render(<DocumentViewer file={file} regions={regions} selection={null} />);
  await act(async () => {});
  await act(async () => { await vi.advanceTimersByTimeAsync(15000); });
  expect(screen.getByRole('alert').textContent).toContain('timed out');
  expect(task.destroy).toHaveBeenCalled();
  view.unmount();
  vi.useRealTimers();
  let resolveFirst;
  const oldTask = { promise: new Promise(resolve => { resolveFirst = resolve; }), destroy: vi.fn() };
  vi.mocked(loadLocalPdf).mockReturnValueOnce(oldTask).mockReturnValueOnce({ promise: Promise.resolve(pdf), destroy: vi.fn() });
  const next = new File(['%PDF second'], 'second.pdf');
  next.arrayBuffer = vi.fn().mockResolvedValue(new ArrayBuffer(4));
  const second = render(<DocumentViewer file={file} regions={regions} selection={null} />);
  await waitFor(() => expect(loadLocalPdf).toHaveBeenCalledTimes(2));
  second.rerender(<DocumentViewer file={next} regions={regions} selection={null} />);
  await screen.findByRole('img', { name: /Original PDF page 1/ });
  const stale = { numPages: 7, getPage: vi.fn() };
  await act(async () => { resolveFirst(stale); });
  expect(oldTask.destroy).toHaveBeenCalled();
  expect(stale.getPage).not.toHaveBeenCalled();
  expect(screen.getByRole('combobox', { name: 'PDF page' }).options.length).toBe(3);
});

test('shows missing reliable locations without suppressing the original page', async () => {
  page.rotate = 180;
  render(<DocumentViewer file={file} regions={[{ ...regions[0], source: { ...source, pageNumber: 1 } }]} selection={null} />);
  await screen.findByRole('img', { name: /Original PDF page 1/ });
  expect(document.querySelectorAll('polygon').length).toBe(0);
  expect(screen.getByText(/cannot be mapped reliably/)).toBeTruthy();
});

test('cancels timed-out page rendering, destroys workers, and never shows incomplete outlines', async () => {
  vi.useFakeTimers();
  const cancel = vi.fn();
  page.render.mockReturnValue({ promise: new Promise(() => {}), cancel });
  render(<DocumentViewer file={file} regions={regions} selection={null} />);
  await act(async () => {});
  await act(async () => { await vi.advanceTimersByTimeAsync(15000); });
  expect(screen.getByRole('alert').textContent).toContain('too long to render');
  expect(cancel).toHaveBeenCalled();
  expect(task.destroy).toHaveBeenCalled();
  expect(screen.queryByRole('img')).toBeNull();
  expect(document.querySelectorAll('polygon').length).toBe(0);
});

test('does not commit stale page renders after rapid page changes', async () => {
  let resolveFirst;
  const oldRender = { promise: new Promise(resolve => { resolveFirst = resolve; }), cancel: vi.fn() };
  page.render.mockReturnValueOnce(oldRender);
  render(<DocumentViewer file={file} regions={regions} selection={null} />);
  await waitFor(() => expect(page.render).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
  await screen.findByRole('img', { name: /Original PDF page 2/ });
  await act(async () => { resolveFirst(); });
  expect(screen.queryByRole('img', { name: /Original PDF page 1/ })).toBeNull();
  expect(oldRender.cancel).toHaveBeenCalled();
  expect(document.querySelector('polygon').getAttribute('points')).toBe('100,200 400,200 400,300 100,300');
});
