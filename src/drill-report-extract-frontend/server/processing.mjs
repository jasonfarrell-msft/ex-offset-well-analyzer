import { isDeepStrictEqual } from 'node:util';
import { AppError } from './errors.mjs';
import { AdmissionGate } from './limits.mjs';
import { PROCESS_MAX_BYTES } from './fabric.mjs';

const invalid = () => new AppError(400, 'invalid_process_data', 'Submit the complete, unchanged extracted result.');
const objectKeys = (value, required, optional = []) => value !== null && typeof value === 'object'
  && !Array.isArray(value) && required.every(key => Object.hasOwn(value, key))
  && Object.keys(value).every(key => required.includes(key) || optional.includes(key));
const fraction = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;

export function sanitizeSourceFileName(header) {
  if (typeof header !== 'string' || !header || header.length > 2048) return null;
  let name;
  try { name = decodeURIComponent(header); }
  catch { return null; }
  if (name.length > 255 || /[\u0000-\u001f\u007f]/.test(name)) return null;
  name = name.split(/[\\/]/).at(-1).replace(/[^A-Za-z0-9._ -]/g, '_')
    .slice(0, 180).replace(/^[. ]+|[. ]+$/g, '');
  return /[A-Za-z0-9]/.test(name) ? name : null;
}

export function sanitizeBundleLineage(headers) {
  const names = [
    'x-drill-bundle-name', 'x-drill-bundle-sha256', 'x-drill-report-index',
    'x-drill-report-total', 'x-drill-report-label', 'x-drill-source-start',
    'x-drill-source-end',
  ];
  if (!names.some(name => headers[name] !== undefined)) return null;
  let bundleName = null;
  if (typeof headers['x-drill-bundle-name'] === 'string') {
    bundleName = sanitizeSourceFileName(headers['x-drill-bundle-name'].slice(0, 2048));
  }
  const sha256 = headers['x-drill-bundle-sha256'];
  const index = Number(headers['x-drill-report-index']);
  const total = Number(headers['x-drill-report-total']);
  const start = Number(headers['x-drill-source-start']);
  const end = Number(headers['x-drill-source-end']);
  let reportLabel = null;
  if (typeof headers['x-drill-report-label'] === 'string') {
    let decodedLabel = headers['x-drill-report-label'];
    try { decodedLabel = decodeURIComponent(decodedLabel); } catch { decodedLabel = ''; }
    reportLabel = decodedLabel.replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/[^A-Za-z0-9 ._()-]/g, '_').trim().slice(0, 120);
    if (!reportLabel || !/[A-Za-z0-9]/.test(reportLabel)) reportLabel = null;
  }
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(sha256)
      || !Number.isInteger(index) || index < 1 || index > 31
      || !Number.isInteger(total) || total < 1 || total > 31
      || index > total || !Number.isInteger(start) || start < 1 || start > 62
      || !Number.isInteger(end) || end < start || end > 62) {
    throw new AppError(400, 'invalid_bundle_lineage', 'The report bundle lineage is invalid.');
  }
  return {
    bundleName, bundleSha256: sha256.toLowerCase(), reportIndex: index,
    reportTotal: total, reportLabel, sourcePageStart: start, sourcePageEnd: end,
  };
}

export function createBronzeEnvelope(job, sentAt, override = null) {
  if (!job.rawResult || typeof job.rawResult !== 'object' || Array.isArray(job.rawResult)) {
    throw new AppError(503, 'processing_source_unavailable', 'The complete source result is unavailable. Contact the operator.');
  }
  const overrideMetadata = override ? {
    eligibilityOverride: true,
    originalEligibilityStatus: override.originalEligibilityStatus,
    originalEligibilityReasons: override.originalEligibilityReasons,
    overriddenAt: sentAt,
    ...(override.overrideNote ? { overrideNote: override.overrideNote } : {}),
  } : {};
  const envelope = {
    metadata: { ...job.metadata, sentAt, ...overrideMetadata },
    extracted: job.result,
    rawResult: job.rawResult,
  };
  let length;
  try { length = Buffer.byteLength(JSON.stringify(envelope), 'utf8'); }
  catch { throw new AppError(413, 'process_limit', 'The complete Bronze JSON exceeds safe serialization limits. Contact the operator.'); }
  if (length > PROCESS_MAX_BYTES) {
    throw new AppError(413, 'process_limit', 'The complete Bronze JSON must be at most 2 MiB. No data was sent to Fabric.');
  }
  return envelope;
}

export function validateProcessData(body) {
  if (!objectKeys(body, ['analysisId', 'data'], ['allowNeedsReviewOverride', 'overrideNote'])
    || typeof body.analysisId !== 'string'
    || !/^[A-Za-z0-9_-]{43}$/.test(body.analysisId)) throw invalid();
  if (Object.hasOwn(body, 'allowNeedsReviewOverride') && typeof body.allowNeedsReviewOverride !== 'boolean') {
    throw invalid();
  }
  let overrideNote = null;
  if (Object.hasOwn(body, 'overrideNote') && body.overrideNote !== null) {
    if (typeof body.overrideNote !== 'string' || body.overrideNote.length > 256
        || /[\u0000-\u001f\u007f]/.test(body.overrideNote)) throw invalid();
    const trimmed = body.overrideNote.trim();
    if (trimmed.length > 200) throw invalid();
    if (trimmed.length > 0) {
      if (body.allowNeedsReviewOverride !== true) throw invalid();
      overrideNote = trimmed;
    }
  }
  const data = body.data;
  if (!objectKeys(data, ['tables', 'truncated', 'warnings']) || typeof data.truncated !== 'boolean'
    || typeof data.warnings !== 'boolean' || !Array.isArray(data.tables) || data.tables.length > 2000) throw invalid();
  let rows = 0;
  let sources = 0;
  for (const table of data.tables) {
    if (!objectKeys(table, ['name', 'rows']) || typeof table.name !== 'string' || !/^Document [1-9]\d{0,15}$/.test(table.name)
      || !Array.isArray(table.rows) || table.rows.length < 1 || (rows += table.rows.length) > 2000) throw invalid();
    for (const row of table.rows) {
      if (!objectKeys(row, ['path', 'value', 'confidence', 'sources'], ['sourceIncomplete'])
        || typeof row.path !== 'string' || row.path.length > 1000
        || typeof row.value !== 'string' || row.value.length > 4012
        || !(row.confidence === null || fraction(row.confidence))
        || (Object.hasOwn(row, 'sourceIncomplete') && row.sourceIncomplete !== true)
        || !Array.isArray(row.sources) || row.sources.length > 32 || (sources += row.sources.length) > 4000) throw invalid();
      for (const source of row.sources) {
        if (!objectKeys(source, ['pageNumber', 'polygon', 'width', 'height', 'unit'])
          || !Number.isInteger(source.pageNumber) || source.pageNumber < 1 || source.pageNumber > 62
          || !Array.isArray(source.polygon) || source.polygon.length !== 8 || !source.polygon.every(fraction)
          || !Number.isFinite(source.width) || source.width <= 0 || !Number.isFinite(source.height) || source.height <= 0
          || !['inch', 'pixel'].includes(source.unit)) throw invalid();
      }
    }
  }
  return {
    analysisId: body.analysisId,
    data,
    ...(body.allowNeedsReviewOverride === true ? { allowNeedsReviewOverride: true } : {}),
    ...(overrideNote ? { overrideNote } : {}),
  };
}

export function requireMatchingResult(data, result) {
  if (!isDeepStrictEqual(data, result)) throw new AppError(409, 'result_mismatch', 'Submit the complete, unchanged extracted result.');
}

export function createProcessingGate(config, now) {
  // Independent processing reservations never refund or reset analysis usage.
  return new AdmissionGate({
    ...config, hourlyPages: config.hourlyRequests,
    dailyPages: config.dailyRequests, lifetimePages: config.lifetimeRequests,
    analysisConcurrency: 1, attemptLimit: 10,
  }, now);
}

export async function readProcessBody(req) {
  const bytes = await new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    const finish = error => {
      clearTimeout(timer);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('aborted', onAborted);
      req.off('error', onError);
      if (error) { req.resume(); reject(error); }
      else resolve(Buffer.concat(chunks));
    };
    const onData = chunk => {
      size += chunk.length;
      if (size > PROCESS_MAX_BYTES) finish(new AppError(413, 'process_limit', 'Extracted data must be at most 2 MiB.'));
      else chunks.push(chunk);
    };
    const onEnd = () => finish();
    const onAborted = () => finish(new AppError(400, 'process_interrupted', 'The processing request was interrupted.'));
    const onError = () => finish(new AppError(400, 'process_interrupted', 'The processing request was interrupted.'));
    const timer = setTimeout(() => finish(new AppError(408, 'process_timeout', 'The processing request took too long.')), 10_000);
    req.on('data', onData);
    req.once('end', onEnd);
    req.once('aborted', onAborted);
    req.once('error', onError);
  });
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch { throw invalid(); }
}
