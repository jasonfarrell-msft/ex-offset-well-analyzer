import { AppError } from './errors.mjs';

export const BOUNDARY_MAX_BYTES = 512 * 1024;
const scope = 'https://cognitiveservices.azure.com/.default';
const labelPattern = /^[A-Za-z0-9][A-Za-z0-9 ._()-]{0,119}$/;

export function sanitizeBoundaryLabel(value, fallback) {
  if (typeof value !== 'string') return fallback;
  let label = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/[^A-Za-z0-9 ._()-]/g, '_').trim();
  label = label.replace(/^[. ]+|[. ]+$/g, '').slice(0, 120);
  return labelPattern.test(label) ? label : fallback;
}

export function validateBoundaryRequest(body, config) {
  if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).some(key => !['totalPages', 'pages'].includes(key))
      || !Object.hasOwn(body, 'totalPages') || !Object.hasOwn(body, 'pages')
      || !Number.isInteger(body.totalPages) || body.totalPages < 1 || body.totalPages > config.maxPages
      || !Array.isArray(body.pages) || body.pages.length !== body.totalPages) {
    throw new AppError(400, 'invalid_boundary_request', 'Submit bounded page-header data for every PDF page.');
  }
  for (const [index, page] of body.pages.entries()) {
    if (!page || typeof page !== 'object' || Array.isArray(page)
        || Object.keys(page).some(key => !['pageNumber', 'headerText', 'footerText', 'thumbnailBase64'].includes(key))
        || page.pageNumber !== index + 1
        || (page.headerText !== undefined && (typeof page.headerText !== 'string' || page.headerText.length > 500))
        || (page.footerText !== undefined && (typeof page.footerText !== 'string' || page.footerText.length > 500))
        || (page.thumbnailBase64 !== undefined && (typeof page.thumbnailBase64 !== 'string'
          || page.thumbnailBase64.length > 20000 || !/^[A-Za-z0-9+/]*={0,2}$/.test(page.thumbnailBase64)))) {
      throw new AppError(400, 'invalid_boundary_request', 'Submit bounded page-header data for every PDF page.');
    }
  }
  return body;
}

export function validateBoundaryResponse(body, totalPages, maxReports = 31) {
  if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).length !== 1 || !Array.isArray(body.reports)
      || body.reports.length < 1 || body.reports.length > maxReports) {
    throw new AppError(502, 'boundary_result_invalid', 'Report boundaries could not be determined safely.');
  }
  let expectedStart = 1;
  const reports = [];
  for (const [index, report] of body.reports.entries()) {
    if (!report || typeof report !== 'object' || Array.isArray(report)
        || Object.keys(report).length !== 3
        || !Object.hasOwn(report, 'startPage') || !Object.hasOwn(report, 'endPage') || !Object.hasOwn(report, 'label')
        || !Number.isInteger(report.startPage) || !Number.isInteger(report.endPage)
        || report.startPage !== expectedStart || report.endPage < report.startPage
        || report.endPage > totalPages) {
      throw new AppError(502, 'boundary_result_invalid', 'Report boundaries could not be determined safely.');
    }
    const fallback = `Report ${index + 1}`;
    const label = sanitizeBoundaryLabel(report.label, fallback);
    reports.push({ startPage: report.startPage, endPage: report.endPage, label });
    expectedStart = report.endPage + 1;
  }
  if (expectedStart !== totalPages + 1) {
    throw new AppError(502, 'boundary_result_invalid', 'Report boundaries did not cover every PDF page.');
  }
  return { reports };
}

export async function readBoundaryBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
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
      if (size > maxBytes) finish(new AppError(413, 'boundary_limit', 'Boundary detection data exceeds the safe request limit.'));
      else chunks.push(chunk);
    };
    const onEnd = () => finish();
    const onAborted = () => finish(new AppError(400, 'boundary_interrupted', 'Boundary detection was interrupted.'));
    const onError = () => finish(new AppError(400, 'boundary_interrupted', 'Boundary detection was interrupted.'));
    const timer = setTimeout(() => finish(new AppError(408, 'boundary_timeout', 'Boundary detection took too long.')), 10_000);
    req.on('data', onData);
    req.once('end', onEnd);
    req.once('aborted', onAborted);
    req.once('error', onError);
  });
}

export class BoundaryDetector {
  constructor(config, credential, { fetchImpl = fetch, now = Date.now } = {}) {
    this.config = config;
    this.credential = credential;
    this.fetch = fetchImpl;
    this.now = now;
  }

  async detect(payload) {
    const c = this.config;
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(c.boundaryDeployment)
        || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}(?:-preview)?$/.test(c.boundaryApiVersion)) {
      throw new AppError(503, 'boundary_configuration', 'Boundary detection is not configured.');
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), c.boundaryTimeoutMs);
    try {
      const token = await this.credential.getToken(scope, { abortSignal: controller.signal });
      if (!token?.token) throw new AppError(503, 'identity_unavailable', 'Boundary detection identity is unavailable.');
      const url = `${c.foundryEndpoint}/openai/deployments/${encodeURIComponent(c.boundaryDeployment)}/chat/completions?api-version=${encodeURIComponent(c.boundaryApiVersion)}`;
      const response = await this.fetch(url, {
        method: 'POST',
        redirect: 'error',
        signal: controller.signal,
        headers: { Authorization: `Bearer ${token.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: [
            { role: 'system', content: 'Determine report boundaries for a PDF. Return only JSON matching the supplied schema. Never infer a page as included outside a report. If boundaries cannot be established, return reports: [].' },
            { role: 'user', content: JSON.stringify(payload) },
          ],
          max_completion_tokens: 4000,
          temperature: 0,
          response_format: {
            type: 'json_schema',
            json_schema: {
              name: 'report_boundaries',
              strict: true,
              schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  reports: {
                    type: 'array',
                    minItems: 1,
                    maxItems: c.boundaryMaxReports,
                    items: {
                      type: 'object',
                      additionalProperties: false,
                      properties: {
                        startPage: { type: 'integer', minimum: 1, maximum: c.maxPages },
                        endPage: { type: 'integer', minimum: 1, maximum: c.maxPages },
                        label: { type: 'string', maxLength: 120 },
                      },
                      required: ['startPage', 'endPage', 'label'],
                    },
                  },
                },
                required: ['reports'],
              },
            },
          },
        }),
      });
      if (!response.body) throw new AppError(502, 'boundary_upstream', 'Boundary detection returned no result.');
      let bytes = 0;
      const chunks = [];
      const reader = response.body.getReader();
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > 64 * 1024) throw new AppError(502, 'boundary_result_large', 'Boundary detection returned too much data.');
          chunks.push(Buffer.from(value));
        }
      } finally {
        await reader.cancel();
      }
      if (response.status !== 200) throw new AppError(502, 'boundary_upstream', 'Boundary detection could not determine report boundaries.');
      let parsed;
      try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { throw new AppError(502, 'boundary_result_invalid', 'Boundary detection returned invalid JSON.'); }
      const content = parsed?.choices?.[0]?.message?.content;
      if (typeof content !== 'string') throw new AppError(502, 'boundary_result_invalid', 'Boundary detection returned an invalid result.');
      let reports;
      try { reports = JSON.parse(content); }
      catch { throw new AppError(502, 'boundary_result_invalid', 'Boundary detection returned invalid boundaries.'); }
      return validateBoundaryResponse(reports, payload.totalPages, c.boundaryMaxReports);
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(502, 'boundary_upstream', 'Boundary detection could not determine report boundaries.');
    } finally {
      clearTimeout(timer);
    }
  }
}
