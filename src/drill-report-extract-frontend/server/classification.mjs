import { setTimeout as sleep } from 'node:timers/promises';
import { AppError, logError } from './errors.mjs';
import { readBoundedJson, validateOperationLocation } from './content-understanding.mjs';

const scope = 'https://cognitiveservices.azure.com/.default';
const MAX_INSPECT_CHARS = 200_000;

const HEADER_INSPECT_CHARS = 1_500;
const KOC_HEADER_INSPECT_CHARS = 2_000;

export const ALLOWED_DOCUMENT_TYPES = Object.freeze(['KOC', 'PTTEP', 'other']);

const kocOperatorPattern = /\b(?:kuwait\s+oil\s+company|k\.?\s*o\.?\s*c\.?)\b/i;
const kocOpDistPattern = /\boperational\s+distribution\b/i;
const kocHrsPattern = /\bhrs\b/i;
const kocProductivePattern = /(?:(?:^|[\s|,/])(?:p|np)(?=$|[\s|,/])|\b(?:productive|non[\s-]?productive)\b)/i;
const kocNonProductivePattern = /(?:(?:^|[\s|,/])np(?=$|[\s|,/])|\bnon[\s-]?productive\b)/i;

const pttepOperatorPattern = /\b(?:pttep|ptt\s+exploration\s+and\s+production)\b/i;
const startTimePattern = /\bstart\s*time\b/i;
const endTimePattern = /\bend\s*time\b/i;
const timeLogPattern = /\b(?:time\s*log|operations\s*summary|24\s*hrs?\s*operations|activity\s*log)\b/i;
const fromTimeHeaderPattern = /\b(?:from|start)\b/i;
const toTimeHeaderPattern = /\b(?:to|end)\b/i;
const nonDrillingReportPattern = /\b(?:(?:daily\s+)?workover\s+report|(?:daily\s+)?completion\s+report|well\s*intervention\s+report|well\s*test\s+report|wireline\s+report|mud\s+report|incident\s+report|weekly\s+safety)\b/i;
const drillingHeaderPattern = /\b(?:daily\s+drilling\s+report|drilling\s+report|ddr)\b/i;

const htmlEntities = Object.freeze({
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  '#39': "'",
  '#x27': "'",
});

const htmlTagPattern = /<\/?(?:table|thead|tbody|tfoot|tr|th|td|caption|colgroup|col|br|p|div|span|figure|figcaption|sup|sub|b|i|u|strong|em|hr|ul|ol|li|h[1-6]|a|img)(?:\s+[a-zA-Z][a-zA-Z0-9-]{0,31}(?:=(?:"[^"<>\n]{0,64}"|'[^'<>\n]{0,64}'|[a-zA-Z0-9._-]{1,32}))?){0,8}\s*\/?>/gi;

export function normalizeClassificationText(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  return raw
    .slice(0, MAX_INSPECT_CHARS)
    .replace(/<!--|-->/g, ' ')
    .replace(htmlTagPattern, ' ')
    .replace(/&(nbsp|amp|lt|gt|quot|apos|#39|#x27);/gi, (_m, key) => htmlEntities[key.toLowerCase()] ?? ' ')
    .replace(/[ \t\r\f\v]+/g, ' ')
    .replace(/\n+/g, '\n')
    .trim();
}

function extractClassificationText(content) {
  if (typeof content?.markdown === 'string' && content.markdown.trim()) {
    return normalizeClassificationText(content.markdown);
  }
  if (Array.isArray(content?.paragraphs)) {
    const parts = [];
    let len = 0;
    for (const para of content.paragraphs) {
      if (typeof para?.content !== 'string') continue;
      parts.push(para.content);
      len += para.content.length;
      if (len >= MAX_INSPECT_CHARS) break;
    }
    return normalizeClassificationText(parts.join('\n'));
  }
  return '';
}

function kocStructuralCuesNormalized(normalized) {
  if (!normalized) return false;
  const header = normalized.slice(0, KOC_HEADER_INSPECT_CHARS);
  if (kocOperatorPattern.test(header)) return true;
  return kocOpDistPattern.test(normalized) && kocHrsPattern.test(normalized)
    && kocProductivePattern.test(normalized) && kocNonProductivePattern.test(normalized);
}

function kocDrillingCuesNormalized(normalized) {
  if (!normalized) return false;
  const header = normalized.slice(0, KOC_HEADER_INSPECT_CHARS);
  if (!kocOperatorPattern.test(header)) return false;
  if (nonDrillingReportPattern.test(header)) return false;
  if (!drillingHeaderPattern.test(header)) return false;
  const opMatch = kocOpDistPattern.exec(normalized);
  if (!opMatch) return false;
  const opWindow = normalized.slice(Math.max(0, opMatch.index - 160), opMatch.index + 2000);
  return kocHrsPattern.test(opWindow) && (kocProductivePattern.test(opWindow) || kocNonProductivePattern.test(opWindow));
}

function pttepConflictCuesNormalized(normalized) {
  if (!normalized) return false;
  const header = normalized.slice(0, KOC_HEADER_INSPECT_CHARS);
  if (pttepOperatorPattern.test(header)) return true;
  return startTimePattern.test(normalized) && endTimePattern.test(normalized);
}

function pttepStructuralCuesNormalized(normalized) {
  if (!normalized) return false;
  const header = normalized.slice(0, HEADER_INSPECT_CHARS);
  if (!pttepOperatorPattern.test(header)) return false;
  if (nonDrillingReportPattern.test(header)) return false;
  if (!drillingHeaderPattern.test(header)) return false;
  const hasStartEnd = startTimePattern.test(normalized) && endTimePattern.test(normalized);
  const hasTimeLogRange = timeLogPattern.test(normalized) && fromTimeHeaderPattern.test(normalized) && toTimeHeaderPattern.test(normalized);
  return hasStartEnd || hasTimeLogRange;
}

export function hasKocStructuralCues(text) {
  return kocStructuralCuesNormalized(normalizeClassificationText(text));
}

export function hasKocDrillingStructuralCues(text) {
  return kocDrillingCuesNormalized(normalizeClassificationText(text));
}

export function hasPttepConflictCues(text) {
  return pttepConflictCuesNormalized(normalizeClassificationText(text));
}

export function hasPttepStructuralCues(text) {
  return pttepStructuralCuesNormalized(normalizeClassificationText(text));
}

export function evaluateClassificationResult(rawResult, pageCount, config) {
  if (!Number.isInteger(pageCount) || pageCount < 1 || pageCount > 62) {
    throw new AppError(502, 'classification_invalid', 'The classifier could not validate the report page count.');
  }
  if (!rawResult || typeof rawResult !== 'object' || Array.isArray(rawResult)) {
    throw new AppError(502, 'classification_invalid', 'The classifier returned an invalid result.');
  }
  if (Array.isArray(rawResult.warnings) && rawResult.warnings.length > 0) {
    throw new AppError(502, 'classification_ambiguous', 'Document classification returned warnings and cannot be routed automatically.');
  }
  if (!Array.isArray(rawResult.contents) || rawResult.contents.length !== 1) {
    throw new AppError(502, 'classification_ambiguous', 'Document classification returned an unexpected document count.');
  }
  const content = rawResult.contents[0];
  if (!content || typeof content !== 'object' || Array.isArray(content)) {
    throw new AppError(502, 'classification_invalid', 'The classifier returned an invalid content object.');
  }
  if (content.kind !== undefined && content.kind !== 'document') {
    throw new AppError(502, 'classification_invalid', 'The classifier returned a non-document content kind.');
  }
  if (content.startPageNumber !== undefined && content.startPageNumber !== 1) {
    throw new AppError(502, 'classification_ambiguous', 'Document classification did not start on page 1.');
  }
  if (content.endPageNumber !== undefined && content.endPageNumber !== pageCount) {
    throw new AppError(502, 'classification_ambiguous', 'Document classification did not cover every report page.');
  }

  let category = null;
  if (Array.isArray(content.segments)) {
    if (content.segments.length !== 1) {
      throw new AppError(502, 'classification_ambiguous', 'Document classification returned multiple or missing segments for a single report.');
    }
    const segment = content.segments[0];
    if (!segment || typeof segment !== 'object'
        || segment.startPageNumber !== 1 || segment.endPageNumber !== pageCount
        || typeof segment.category !== 'string') {
      throw new AppError(502, 'classification_ambiguous', 'Document classification segment did not cleanly cover the whole report.');
    }
    category = segment.category.trim();
    if (typeof content.category === 'string' && content.category.trim() !== category) {
      throw new AppError(502, 'classification_ambiguous', 'Document classification returned conflicting category values.');
    }
  } else if (typeof content.category === 'string') {
    if (content.startPageNumber !== 1 || content.endPageNumber !== pageCount) {
      throw new AppError(502, 'classification_ambiguous', 'Document classification did not confirm full report page coverage.');
    }
    category = content.category.trim();
  }

  if (!ALLOWED_DOCUMENT_TYPES.includes(category)) {
    throw new AppError(502, 'classification_invalid', 'The classifier returned an unrecognized category value.');
  }

  const base = {
    classifierAnalyzerId: config.classifierAnalyzerId,
    classifierApiVersion: config.classifierApiVersion,
    classifierProjectName: config.classifierProjectName,
  };

  if (category === 'other') {
    return {
      ...base,
      documentType: 'other',
      route: 'declined',
      structureVerified: true,
      reasonCode: 'other_unrecognized',
    };
  }

  const text = extractClassificationText(content);

  if (category === 'KOC') {
    if (pttepConflictCuesNormalized(text)) {
      return {
        ...base,
        documentType: 'other',
        route: 'declined',
        structureVerified: false,
        reasonCode: 'conflicting_layout',
      };
    }
    if (!kocDrillingCuesNormalized(text)) {
      return {
        ...base,
        documentType: 'other',
        route: 'declined',
        structureVerified: false,
        reasonCode: 'unverified_koc_structure',
      };
    }
    return {
      ...base,
      documentType: 'KOC',
      route: 'extract_koc',
      structureVerified: true,
      reasonCode: 'koc_verified',
    };
  }

  // Category is 'PTTEP': independently verify source structure before routing to the PTTEP extractor.
  if (kocStructuralCuesNormalized(text)) {
    return {
      ...base,
      documentType: 'other',
      route: 'declined',
      structureVerified: false,
      reasonCode: 'conflicting_layout',
    };
  }
  if (!pttepStructuralCuesNormalized(text)) {
    return {
      ...base,
      documentType: 'other',
      route: 'declined',
      structureVerified: false,
      reasonCode: 'unverified_pttep_structure',
    };
  }
  return {
    ...base,
    documentType: 'PTTEP',
    route: 'extract_pttep',
    structureVerified: true,
    reasonCode: 'pttep_verified',
  };
}

export class ContentUnderstandingClassifier {
  constructor(config, credential, { fetchImpl = fetch, delay = sleep, now = Date.now } = {}) {
    this.config = config;
    this.credential = credential;
    this.fetch = fetchImpl;
    this.delay = delay;
    this.now = now;
  }

  async request(url, options = {}, timeoutMs = 30_000) {
    const signal = AbortSignal.timeout(Math.max(1, Math.min(30_000, Math.ceil(timeoutMs))));
    const token = await this.credential.getToken(scope, { abortSignal: signal });
    if (!token?.token) throw new AppError(503, 'identity_unavailable', 'The backend identity is unavailable.');
    return this.fetch(url, {
      ...options, signal, redirect: 'error',
      headers: { ...options.headers, Authorization: `Bearer ${token.token}` },
    });
  }

  async verify() {
    const c = this.config;
    const response = await this.request(
      `${c.endpoint}/contentunderstanding/analyzers/${c.classifierAnalyzerId}?api-version=${c.classifierApiVersion}`,
    );
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new AppError(503, 'classifier_access', 'The backend cannot read the configured document classifier.');
    }
    const body = await readBoundedJson(response);
    const categories = body.config?.contentCategories;
    const hasAllCategories = categories && typeof categories === 'object'
      && ALLOWED_DOCUMENT_TYPES.every(name => Object.hasOwn(categories, name));
    if (String(body.status).toLowerCase() !== 'ready' || body.config?.enableSegment === true || !hasAllCategories) {
      throw new AppError(503, 'classifier_not_ready', 'The configured document classifier is not ready.');
    }
  }

  async classify(bytes, pageCount, { timeoutMs = this.config.analysisTimeoutMs } = {}) {
    const c = this.config;
    const deadline = this.now() + timeoutMs;
    let accepted = false;
    let operation;
    try {
      // The billable classification POST is never retried, even when acceptance is uncertain.
      accepted = true;
      const response = await this.request(
        `${c.endpoint}/contentunderstanding/analyzers/${c.classifierAnalyzerId}:analyzeBinary?api-version=${c.classifierApiVersion}`,
        { method: 'POST', headers: { 'Content-Type': 'application/pdf' }, body: bytes },
        Math.max(1, deadline - this.now()),
      );
      if (response.status !== 202) {
        await response.body?.cancel();
        accepted = response.status < 400 || response.status >= 500;
        throw new AppError(502, 'classification_rejected', 'The classifier could not accept this report. Contact the operator.', { uncertain: accepted });
      }
      operation = validateOperationLocation(response.headers.get('operation-location'), c, c.classifierApiVersion);
      await response.body?.cancel();
    } catch (error) {
      if (error instanceof AppError) {
        if (accepted) error.uncertain = true;
        if (operation) error.operation = operation;
        error.stage = 'classify';
        throw error;
      }
      const failure = new AppError(502, 'classifier_unavailable', 'The classification service could not be reached. Do not automatically retry; contact the operator.', { uncertain: accepted });
      if (operation) failure.operation = operation;
      failure.stage = 'classify';
      throw failure;
    }
    return this.poll(operation, pageCount, Math.max(1, deadline - this.now()), 2000);
  }

  async reconcile(operation, pageCount) {
    const validated = validateOperationLocation(operation, this.config, this.config.classifierApiVersion);
    return this.poll(validated, pageCount, this.config.recoveryTimeoutMs, this.config.recoveryPollMs);
  }

  async poll(operation, pageCount, timeoutMs, intervalMs) {
    const deadline = this.now() + timeoutMs;
    let waitMs = intervalMs;
    let resolved = false;
    try {
      while (this.now() < deadline) {
        await this.delay(Math.min(waitMs, deadline - this.now()));
        if (this.now() >= deadline) break;
        let poll;
        let body;
        try {
          poll = await this.request(operation, {}, deadline - this.now());
        } catch {
          logError('classification_poll_retry', new AppError(502, 'poll_transport', 'Classification status check temporarily unavailable.'));
          waitMs = 30_000;
          continue;
        }
        try {
          if ([408, 429, 500, 502, 503, 504].includes(poll.status)) {
            waitMs = retryDelay(poll.headers.get('retry-after'), this.now(), intervalMs);
            await poll.body?.cancel();
            logError('classification_poll_retry', new AppError(502, 'poll_transient', 'Classification status check temporarily unavailable.'));
            continue;
          }
          if (poll.status !== 200) {
            await poll.body?.cancel();
            throw new AppError(502, 'poll_failed', 'The classification status could not be retrieved.');
          }
          body = await readBoundedJson(poll);
        } catch (error) {
          if (!(error instanceof TypeError) && !['TimeoutError', 'AbortError'].includes(error.name)
              && !(error instanceof AppError && error.code === 'identity_unavailable')) throw error;
          logError('classification_poll_retry', new AppError(502, 'poll_transport', 'Classification status check temporarily unavailable.'));
          waitMs = 30_000;
          continue;
        }
        const status = String(body.status).toLowerCase();
        if (status === 'succeeded') {
          resolved = true;
          return evaluateClassificationResult(body.result, pageCount, this.config);
        }
        if (status === 'failed' || status === 'canceled') {
          resolved = true;
          throw new AppError(502, 'classification_failed', 'The classifier could not classify this report. Try a clearer PDF or contact the operator.');
        }
        if (!['running', 'notstarted'].includes(status)) {
          throw new AppError(502, 'unknown_status', 'The classifier returned an unexpected operation status.');
        }
        waitMs = retryDelay(poll.headers.get('retry-after'), this.now(), intervalMs);
      }
      throw new AppError(504, 'analysis_timeout', 'Classification is taking longer than expected. Uploads remain paused while the existing operation is checked. Do not resubmit it.');
    } catch (error) {
      const failure = error instanceof AppError ? error
        : new AppError(502, 'classifier_unavailable', 'The classification status is unavailable. Do not resubmit this report.');
      failure.uncertain = !resolved;
      failure.stage = 'classify';
      if (!resolved) failure.operation = operation;
      throw failure;
    }
  }
}

function retryDelay(value, now, minimum) {
  if (!value) return minimum;
  const seconds = Number(value);
  const milliseconds = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - now;
  return Number.isFinite(milliseconds) ? Math.max(minimum, milliseconds) : minimum;
}
