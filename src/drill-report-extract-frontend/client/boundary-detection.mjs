import { PDFDocument } from 'pdf-lib';
import { loadLocalPdf } from './pdf-loader.mjs';

export function sanitizeBoundaryLabel(value, fallback = 'Report') {
  if (typeof value !== 'string') return fallback;
  let label = value.replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[^A-Za-z0-9 ._()-]/g, '_').trim();
  label = label.replace(/^[. ]+|[. ]+$/g, '').slice(0, 120);
  return /^[A-Za-z0-9]/.test(label) ? label : fallback;
}

function safeReportName(label, index) {
  const base = sanitizeBoundaryLabel(label, `Report ${index}`);
  return `${base.replace(/[\\/]/g, '_')}.pdf`;
}

function textSnippet(text, limit = 500) {
  return String(text ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, limit);
}

function parseCounter(text) {
  const match = String(text ?? '').match(/\b(?:Page\s*)?(\d{1,3})\s*(?:of|\/)\s*(\d{1,3})\b/i);
  if (!match) return null;
  const current = Number(match[1]);
  const total = Number(match[2]);
  return Number.isInteger(current) && Number.isInteger(total) && current > 0 && total > 0 && current <= total
    ? { current, total } : null;
}

export function completeCounterRanges(counters, totalPages) {
  const ranges = [];
  let cursor = 1;
  while (cursor <= totalPages) {
    const index = cursor - 1;
    const start = counters[index];
    if (!start || start.current !== 1) return null;
    const endExclusive = index + start.total;
    if (endExclusive > totalPages) return null;
    for (let page = index; page < endExclusive; page += 1) {
      const counter = counters[page];
      if (!counter || counter.current !== page - index + 1 || counter.total !== start.total) return null;
    }
    ranges.push({ startPage: cursor, endPage: endExclusive });
    cursor = endExclusive + 1;
  }
  return ranges.length && ranges.length <= 31 ? ranges : null;
}

export function footerResetRanges(counters) {
  if (counters.length < 4) return null;
  const explicit = counters.map(counter => counter?.current ?? null);
  if (explicit.filter(value => value !== null).length < 4) return null;
  const boundaries = [];
  for (let index = 1; index < explicit.length; index += 1) {
    if (explicit[index] === 1 && explicit[index - 1] !== null && explicit[index - 1] > 1) boundaries.push(index + 1);
  }
  if (boundaries.length < 1) return null;
  const ranges = [];
  let start = 1;
  for (const boundary of boundaries) {
    if (boundary <= start) return null;
    ranges.push({ startPage: start, endPage: boundary - 1 });
    start = boundary;
  }
  ranges.push({ startPage: start, endPage: explicit.length });
  if (ranges.length < 2 || ranges.length > 31) return null;
  return ranges;
}

async function outlineRanges(pdf) {
  let outline;
  try { outline = await pdf.getOutline(); } catch { return null; }
  if (!Array.isArray(outline) || outline.length <= 1) return null;
  const starts = [];
  const labels = [];
  for (const item of outline) {
    let destination = item.dest;
    try {
      if (typeof destination === 'string') destination = await pdf.getDestination(destination);
      if (!Array.isArray(destination) || !destination[0]) continue;
      const pageIndex = await pdf.getPageIndex(destination[0]);
      if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= pdf.numPages) continue;
      starts.push(pageIndex + 1);
      labels.push(sanitizeBoundaryLabel(item.title, `Report ${starts.length}`));
    } catch {
      return null;
    }
  }
  if (starts.length !== outline.length || starts.length <= 1) return null;
  const unique = starts.map((startPage, index) => ({ startPage, label: labels[index] }))
    .sort((a, b) => a.startPage - b.startPage)
    .filter((item, index, array) => index === 0 || item.startPage !== array[index - 1].startPage);
  if (unique.length <= 1 || unique[0].startPage !== 1) return null;
  const ranges = unique.map((item, index) => ({
    startPage: item.startPage,
    endPage: index + 1 < unique.length ? unique[index + 1].startPage - 1 : pdf.numPages,
    label: item.label,
  }));
  if (ranges.some(range => range.endPage < range.startPage)) return null;
  if (ranges.length > 31) return null;
  return ranges;
}

async function pageText(pdf, pageNumber) {
  const page = await pdf.getPage(pageNumber);
  const content = await page.getTextContent();
  const items = content.items.map(item => ({
    text: String(item.str ?? ''),
    y: typeof item.transform?.[5] === 'number' ? item.transform[5] : 0,
  })).filter(item => item.text);
  const top = [...items].sort((a, b) => b.y - a.y).slice(0, 18).map(item => item.text).join(' ');
  const bottom = [...items].sort((a, b) => a.y - b.y).slice(0, 18).map(item => item.text).join(' ');
  return {
    fullText: textSnippet(items.map(item => item.text).join(' '), 1800),
    headerText: textSnippet(top, 500),
    footerText: textSnippet(bottom, 500),
  };
}

async function lowResolutionThumbnail(pdf, pageNumber) {
  const page = await pdf.getPage(pageNumber);
  const baseViewport = page.getViewport({ scale: 1 });
  const scale = Math.min(180 / baseViewport.width, 240 / baseViewport.height);
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.floor(viewport.width));
  canvas.height = Math.max(1, Math.floor(viewport.height));
  await page.render({ canvas, viewport }).promise;
  const encoded = canvas.toDataURL('image/jpeg', 0.45).replace(/^data:image\/jpeg;base64,/, '');
  return encoded.length <= 16000 ? encoded : encoded.slice(0, 16000);
}

export async function detectPdfBoundaries(bytes, { onStage = () => {} } = {}) {
  const task = loadLocalPdf(bytes);
  try {
    onStage('Inspecting document boundaries...');
    const pdf = await task.promise;
    if (!Number.isInteger(pdf.numPages) || pdf.numPages < 1 || pdf.numPages > 62) {
      throw new Error('Unsupported PDF page count.');
    }
    if (pdf.numPages === 1) {
      return { reports: [{ startPage: 1, endPage: 1, label: 'Report 1' }], method: 'single-page' };
    }
    const outline = await outlineRanges(pdf);
    if (outline) return { reports: outline, method: 'outline' };

    const pages = [];
    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
      pages.push({ pageNumber, ...(await pageText(pdf, pageNumber)) });
    }
    const counters = pages.map(page => parseCounter(`${page.headerText} ${page.footerText} ${page.fullText}`));
    const completeRanges = completeCounterRanges(counters, pdf.numPages);
    if (completeRanges) {
      const reports = completeRanges.map((range, index) => ({ ...range, label: `Report ${index + 1}` }));
      return { reports, method: 'page-counter' };
    }
    const resetRanges = footerResetRanges(counters);
    if (resetRanges) {
      const reports = resetRanges.map((range, index) => ({ ...range, label: `Report ${index + 1}` }));
      return { reports, method: 'footer-reset' };
    }

    onStage('Detecting report boundaries with AI...');
    const aiPages = [];
    for (const page of pages) {
      const minimalText = page.fullText.length < 40;
      const entry = {
        pageNumber: page.pageNumber,
        headerText: page.headerText,
        footerText: page.footerText,
      };
      if (minimalText) entry.thumbnailBase64 = await lowResolutionThumbnail(pdf, page.pageNumber);
      aiPages.push(entry);
    }
    let response;
    try {
      response = await fetch('/api/detect-boundaries', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Drill-Upload': '1' },
        body: JSON.stringify({ totalPages: pdf.numPages, pages: aiPages }),
      });
    } catch {
      throw new Error('Boundary detection could not be reached. Upload stopped; no reports were analyzed.');
    }
    let result;
    try { result = await response.json(); } catch {
      throw new Error('Boundary detection returned an unreadable result. Upload stopped; no reports were analyzed.');
    }
    if (!response.ok) throw new Error(result.error?.message ?? 'Report boundaries could not be determined. Upload stopped.');
    if (!Array.isArray(result.reports) || result.reports.length < 1 || result.reports.length > 31) {
      throw new Error('Report boundaries could not be determined safely. Upload stopped; no reports were analyzed.');
    }
    let expected = 1;
    const reports = [];
    for (const [index, report] of result.reports.entries()) {
      if (!Number.isInteger(report.startPage) || !Number.isInteger(report.endPage)
          || report.startPage !== expected || report.endPage < report.startPage || report.endPage > pdf.numPages) {
        throw new Error('Report boundaries could not be determined safely. Upload stopped; no reports were analyzed.');
      }
      reports.push({
        startPage: report.startPage,
        endPage: report.endPage,
        label: sanitizeBoundaryLabel(report.label, `Report ${index + 1}`),
      });
      expected = report.endPage + 1;
    }
    if (expected !== pdf.numPages + 1) {
      throw new Error('Report boundaries did not cover every page. Upload stopped; no reports were analyzed.');
    }
    return { reports, method: 'ai' };
  } finally {
    void task.destroy();
  }
}

export async function splitPdfBundle(bytes, reports) {
  if (!Array.isArray(reports) || reports.length < 1 || reports.length > 31) {
    throw new Error('Report boundaries exceed the safe batch limit.');
  }
  const exactInput = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const source = await PDFDocument.load(exactInput, { updateMetadata: false });
  const split = [];
  for (const [index, report] of reports.entries()) {
    const reportPdf = await PDFDocument.create();
    const pageIndexes = [];
    for (let pageNumber = report.startPage; pageNumber <= report.endPage; pageNumber += 1) pageIndexes.push(pageNumber - 1);
    const pages = await reportPdf.copyPages(source, pageIndexes);
    pages.forEach(page => reportPdf.addPage(page));
    const saved = await reportPdf.save({ useObjectStreams: true });
    split.push({
      label: sanitizeBoundaryLabel(report.label, `Report ${index + 1}`),
      startPage: report.startPage,
      endPage: report.endPage,
      file: new File([saved], safeReportName(report.label, index + 1), { type: 'application/pdf' }),
    });
  }
  return split;
}

export async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, '0')).join('');
}
