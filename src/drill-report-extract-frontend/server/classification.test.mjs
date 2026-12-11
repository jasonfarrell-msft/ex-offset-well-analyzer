import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readConfig } from './config.mjs';
import { ContentUnderstandingClassifier, evaluateClassificationResult, hasKocDrillingStructuralCues, hasKocStructuralCues, hasPttepConflictCues, hasPttepStructuralCues, normalizeClassificationText } from './classification.mjs';

const config = readConfig({ ANALYSIS_ENABLED: 'true' });
const credential = { getToken: async () => ({ token: 'synthetic-token' }) };
const jsonResponse = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json', ...headers },
});

const makeResult = ({ category, pages = 2, markdown = '', segments, warnings = [] }) => ({
  analyzerId: config.classifierAnalyzerId,
  apiVersion: config.classifierApiVersion,
  ...(warnings.length ? { warnings } : {}),
  contents: [{
    kind: 'document',
    startPageNumber: 1,
    endPageNumber: pages,
    markdown,
    segments: segments ?? [{ segmentId: 'segment1', startPageNumber: 1, endPageNumber: pages, category }],
  }],
});

test('cu_drill_report_classifier_v1 analyzer definition matches GA 2025-11-01 classifier contract', () => {
  const filePath = fileURLToPath(new URL('../analyzers/cu_drill_report_classifier_v1.json', import.meta.url));
  const def = JSON.parse(readFileSync(filePath, 'utf8'));
  assert.equal(def.baseAnalyzerId, 'prebuilt-document');
  assert.equal(def.tags?.studioProject, 'cu-drill-report-classifier-v1');
  assert.equal(def.models?.completion, 'gpt-5.4-mini');
  assert.equal(def.config?.enableSegment, false);
  assert.equal(def.config?.returnDetails, true);
  assert.deepEqual(Object.keys(def.config?.contentCategories ?? {}).sort(), ['KOC', 'PTTEP', 'other']);
});

test('evaluateClassificationResult routes verified PTTEP and verified KOC, and declines other', () => {
  const pttepMd = 'PTTEP Daily Drilling Report\nWell No: SYN-P1\nTIME LOG\nStart Time | End Time | Comment\n00:00 | 24:00 | Drilling';
  const pttep = evaluateClassificationResult(makeResult({ category: 'PTTEP', pages: 2, markdown: pttepMd }), 2, config);
  assert.equal(pttep.documentType, 'PTTEP');
  assert.equal(pttep.route, 'extract_pttep');
  assert.equal(pttep.structureVerified, true);
  assert.equal(pttep.reasonCode, 'pttep_verified');
  assert.equal(pttep.classifierAnalyzerId, 'cu_drill_report_classifier_v1');
  assert.equal(pttep.classifierProjectName, 'cu-drill-report-classifier-v1');

  const kocMd = 'KUWAIT OIL COMPANY (KOC) DAILY DRILLING REPORT\nOPERATIONAL DISTRIBUTION\nHRS | P | NP';
  const koc = evaluateClassificationResult(makeResult({ category: 'KOC', pages: 1, markdown: kocMd }), 1, config);
  assert.equal(koc.documentType, 'KOC');
  assert.equal(koc.route, 'extract_koc');
  assert.equal(koc.structureVerified, true);
  assert.equal(koc.reasonCode, 'koc_verified');

  const other = evaluateClassificationResult(makeResult({ category: 'other', pages: 1, markdown: 'ACME Safety Notice' }), 1, config);
  assert.equal(other.documentType, 'other');
  assert.equal(other.route, 'declined');
  assert.equal(other.reasonCode, 'other_unrecognized');
});

test('KOC route rejects non-drilling reports, unverified KOC layouts, and conflicting PTTEP cues', () => {
  // Symmetric conflict checks: mixed PTTEP/KOC operator header OR PTTEP Start Time/End Time table
  for (const conflictMd of [
    'PTTEP Daily Drilling Report\nStart Time | End Time\nKOC Operational Distribution HRS P NP',
    'PTTEP / KUWAIT OIL COMPANY DAILY DRILLING REPORT\nOPERATIONAL DISTRIBUTION\nHRS | P | NP',
    'KUWAIT OIL COMPANY (KOC) DAILY DRILLING REPORT\nOPERATIONAL DISTRIBUTION HRS P NP\nStart Time | End Time',
  ]) {
    const conflict = evaluateClassificationResult(
      makeResult({ category: 'KOC', pages: 1, markdown: conflictMd }),
      1, config,
    );
    assert.equal(conflict.documentType, 'other');
    assert.equal(conflict.route, 'declined');
    assert.equal(conflict.structureVerified, false);
    assert.equal(conflict.reasonCode, 'conflicting_layout');
  }

  const nonDrilling = evaluateClassificationResult(
    makeResult({ category: 'KOC', pages: 1, markdown: 'KUWAIT OIL COMPANY (KOC) WORKOVER REPORT\nOPERATIONAL DISTRIBUTION\nHRS | P | NP' }),
    1, config,
  );
  assert.equal(nonDrilling.documentType, 'other');
  assert.equal(nonDrilling.route, 'declined');
  assert.equal(nonDrilling.reasonCode, 'unverified_koc_structure');

  const noOpDist = evaluateClassificationResult(
    makeResult({ category: 'KOC', pages: 1, markdown: 'KUWAIT OIL COMPANY (KOC) DAILY DRILLING REPORT\nSummary only' }),
    1, config,
  );
  assert.equal(noOpDist.documentType, 'other');
  assert.equal(noOpDist.route, 'declined');
  assert.equal(noOpDist.reasonCode, 'unverified_koc_structure');

  assert.equal(hasKocDrillingStructuralCues('KUWAIT OIL COMPANY (KOC) DAILY DRILLING REPORT\nOPERATIONAL DISTRIBUTION\nHRS | P'), true);
  assert.equal(hasKocDrillingStructuralCues('KOC Completion Report\nOPERATIONAL DISTRIBUTION\nHRS | P | NP'), false);
});

test('HTML-table markdown from bordered PDFs verifies KOC, PTTEP, and conflicting/non-drilling layouts identically', () => {
  // Bordered KOC table where Content Understanding emits HTML <table>/<th>/<td>/colspan and entities
  const kocHtml = [
    '<!-- PageHeader="KUWAIT OIL COMPANY (KOC) &amp; DRILLING OPERATIONS" -->',
    '<table><tr><th colspan="6">DAILY DRILLING REPORT</th><th>DD</th><th>MO</th><th>YR</th></tr>',
    '<tr><td>WELL</td><td>SYN-BG-101</td><td>RIG</td><td>SYN-RIG-1</td><td>DAY</td><td>12</td><td>4</td><td>1</td><td>2020</td></tr></table>',
    '<table><thead><tr><th>HRS</th><th>P/NP</th><th colspan="2">OPERATIONAL&nbsp;DISTRIBUTION</th></tr></thead>',
    '<tbody><tr><td>24.00</td><td>P</td><td colspan="2">Drilled 8-1/2&quot; hole &lt; 5500 ft</td></tr></tbody></table>',
  ].join('\n');
  const kocRes = evaluateClassificationResult(makeResult({ category: 'KOC', pages: 2, markdown: kocHtml }), 2, config);
  assert.equal(kocRes.documentType, 'KOC');
  assert.equal(kocRes.route, 'extract_koc');
  assert.equal(kocRes.structureVerified, true);
  assert.equal(kocRes.reasonCode, 'koc_verified');

  // Heavy HTML attribute boilerplate before header/title does not push operator out of header window
  const paddedKocHtml = `<table>${'<tr><td colspan="2" rowspan="1">&nbsp;</td></tr>'.repeat(35)}</table>` + kocHtml;
  const paddedRes = evaluateClassificationResult(makeResult({ category: 'KOC', pages: 2, markdown: paddedKocHtml }), 2, config);
  assert.equal(paddedRes.documentType, 'KOC');
  assert.equal(paddedRes.route, 'extract_koc');

  // Bordered PTTEP HTML table
  const pttepHtml = [
    '<table><tr><th colspan="4">PTTEP Daily Drilling Report</th></tr></table>',
    '<table><thead><tr><th>Start Time</th><th>End Time</th><th>Duration</th><th>Activity</th></tr></thead>',
    '<tbody><tr><td>00:00</td><td>24:00</td><td>24.0</td><td>Drilled 12-1/4&quot; hole</td></tr></tbody></table>',
  ].join('\n');
  const pttepRes = evaluateClassificationResult(makeResult({ category: 'PTTEP', pages: 1, markdown: pttepHtml }), 1, config);
  assert.equal(pttepRes.documentType, 'PTTEP');
  assert.equal(pttepRes.route, 'extract_pttep');
  assert.equal(pttepRes.structureVerified, true);

  // Conflicting HTML table (PTTEP header + KOC HTML operational distribution table) stays declined
  const conflictHtml = pttepHtml + '<table><tr><th>HRS</th><th>P</th><th>NP</th><th>OPERATIONAL DISTRIBUTION</th></tr></table>';
  const conflictPttep = evaluateClassificationResult(makeResult({ category: 'PTTEP', pages: 1, markdown: conflictHtml }), 1, config);
  assert.equal(conflictPttep.documentType, 'other');
  assert.equal(conflictPttep.route, 'declined');
  assert.equal(conflictPttep.reasonCode, 'conflicting_layout');

  const conflictKoc = evaluateClassificationResult(makeResult({ category: 'KOC', pages: 1, markdown: conflictHtml }), 1, config);
  assert.equal(conflictKoc.documentType, 'other');
  assert.equal(conflictKoc.route, 'declined');
  assert.equal(conflictKoc.reasonCode, 'conflicting_layout');

  // Non-drilling KOC HTML table stays declined
  const workoverHtml = '<table><tr><th>KUWAIT OIL COMPANY WORKOVER REPORT</th></tr></table><table><tr><th>HRS</th><th>P/NP</th><th>OPERATIONAL DISTRIBUTION</th></tr></table>';
  const workoverRes = evaluateClassificationResult(makeResult({ category: 'KOC', pages: 1, markdown: workoverHtml }), 1, config);
  assert.equal(workoverRes.documentType, 'other');
  assert.equal(workoverRes.route, 'declined');
  assert.equal(workoverRes.reasonCode, 'unverified_koc_structure');

  // Escaped angle-bracket text (&lt;...&gt;) and non-HTML angle brackets are NEVER stripped on single pass
  const escapedConflictKoc = '<table><tr><th>KUWAIT OIL COMPANY (KOC) DAILY DRILLING REPORT</th></tr><tr><td>&lt;Note: WORKOVER REPORT / PTTEP Start Time End Time&gt;</td></tr><tr><th>OPERATIONAL DISTRIBUTION</th><th>HRS</th><th>P</th><th>NP</th></tr></table>';
  const escapedKocRes = evaluateClassificationResult(makeResult({ category: 'KOC', pages: 1, markdown: escapedConflictKoc }), 1, config);
  assert.equal(escapedKocRes.documentType, 'other');
  assert.equal(escapedKocRes.route, 'declined');
  assert.equal(escapedKocRes.reasonCode, 'conflicting_layout');

  const escapedConflictPttep = '<table><tr><th>PTTEP DAILY DRILLING REPORT</th></tr><tr><td>&lt;Note: Kuwait Oil Company&gt;</td></tr><tr><th>Start Time</th><th>End Time</th></tr></table>';
  const escapedPttepRes = evaluateClassificationResult(makeResult({ category: 'PTTEP', pages: 1, markdown: escapedConflictPttep }), 1, config);
  assert.equal(escapedPttepRes.documentType, 'other');
  assert.equal(escapedPttepRes.route, 'declined');
  assert.equal(escapedPttepRes.reasonCode, 'conflicting_layout');

  // Math inequalities like "< 5500 ft and > 5000 ft" are preserved by normalizeClassificationText
  assert.equal(normalizeClassificationText('<td>depth &lt; 5500 ft and &gt; 5000 ft</td>'), 'depth < 5500 ft and > 5000 ft');
  assert.equal(hasPttepConflictCues('<table><tr><th>Start Time</th><th>End Time</th></tr></table>'), true);
});

test('PTTEP route rejects conflicting KOC layouts, unfamiliar operators, and non-drilling reports', () => {
  // Conflicting KOC + PTTEP cues -> never routed to PTTEP extractor
  const conflictMd = 'PTTEP Daily Drilling Report\nStart Time | End Time\nKuwait Oil Company Operational Distribution HRS P NP';
  const conflict = evaluateClassificationResult(makeResult({ category: 'PTTEP', pages: 1, markdown: conflictMd }), 1, config);
  assert.equal(conflict.documentType, 'other');
  assert.equal(conflict.route, 'declined');
  assert.equal(conflict.structureVerified, false);
  assert.equal(conflict.reasonCode, 'conflicting_layout');

  // Unfamiliar operator even if model guessed PTTEP
  const unknownMd = 'UNFAMILIAR OPERATOR DAILY DRILLING REPORT\nStart Time | End Time\n00:00 | 24:00 | Drilling';
  const unknown = evaluateClassificationResult(makeResult({ category: 'PTTEP', pages: 1, markdown: unknownMd }), 1, config);
  assert.equal(unknown.documentType, 'other');
  assert.equal(unknown.route, 'declined');
  assert.equal(unknown.structureVerified, false);
  assert.equal(unknown.reasonCode, 'unverified_pttep_structure');

  // PTTEP header without Time Log / Start Time-End Time
  const noTimeLog = evaluateClassificationResult(makeResult({ category: 'PTTEP', pages: 1, markdown: 'PTTEP Weekly Safety Memo' }), 1, config);
  assert.equal(noTimeLog.documentType, 'other');
  assert.equal(noTimeLog.route, 'declined');
  assert.equal(noTimeLog.reasonCode, 'unverified_pttep_structure');

  assert.equal(hasKocStructuralCues('Operational Distribution | HRS | P | NP'), true);
  assert.equal(hasPttepStructuralCues('PTT Exploration and Production Daily Drilling Report\nTime Log\nFrom | To'), true);
  assert.equal(hasPttepStructuralCues('PTTEP Daily Drilling Report\n24 Hrs Operations\nFrom | To'), true);
  assert.equal(hasPttepStructuralCues('PTTEP Completion Report\nStart Time | End Time'), false);
  assert.equal(hasPttepStructuralCues('PTTEP Daily Completion Report (see prior DDR)\nStart Time | End Time'), false);
  assert.equal(hasPttepStructuralCues('PTTEP Wireline Report\nStart Time | End Time'), false);
  // Passing mention of KOC deep in body does not false-reject a valid PTTEP report
  const deepFootnote = `${'PTTEP Daily Drilling Report\nStart Time | End Time\n'}${'x'.repeat(2500)} KOC reference`;
  assert.equal(hasKocStructuralCues(deepFootnote), false);
});

test('evaluateClassificationResult throws on warnings, multiple segments, conflicting category, omitted bounds, or invalid category', () => {
  assert.throws(
    () => evaluateClassificationResult(makeResult({ category: 'PTTEP', pages: 1, warnings: [{ message: 'warn' }] }), 1, config),
    { code: 'classification_ambiguous' },
  );
  assert.throws(
    () => evaluateClassificationResult({
      contents: [{
        kind: 'document', startPageNumber: 1, endPageNumber: 1, category: 'KOC',
        segments: [{ segmentId: 's1', startPageNumber: 1, endPageNumber: 1, category: 'PTTEP' }],
      }],
    }, 1, config),
    { code: 'classification_ambiguous' },
  );
  assert.throws(
    () => evaluateClassificationResult({
      contents: [{ kind: 'document', category: 'PTTEP', markdown: 'PTTEP Daily Drilling Report\nStart Time | End Time' }],
    }, 1, config),
    { code: 'classification_ambiguous' },
  );
  assert.throws(
    () => evaluateClassificationResult(makeResult({
      category: 'PTTEP', pages: 2,
      segments: [
        { segmentId: 's1', startPageNumber: 1, endPageNumber: 1, category: 'PTTEP' },
        { segmentId: 's2', startPageNumber: 2, endPageNumber: 2, category: 'KOC' },
      ],
    }), 2, config),
    { code: 'classification_ambiguous' },
  );
  assert.throws(
    () => evaluateClassificationResult(makeResult({
      category: 'PTTEP', pages: 2,
      segments: [{ segmentId: 's1', startPageNumber: 1, endPageNumber: 1, category: 'PTTEP' }],
    }), 2, config),
    { code: 'classification_ambiguous' },
  );
  assert.throws(
    () => evaluateClassificationResult(makeResult({ category: 'UNKNOWN_LABEL', pages: 1 }), 1, config),
    { code: 'classification_invalid' },
  );
});

test('ContentUnderstandingClassifier verifies GA 2025-11-01 readiness and polls without retrying paid POST', async () => {
  const calls = [];
  const opLoc = `${config.endpoint}/contentunderstanding/analyzerResults/cls-op-1?api-version=2025-11-01`;
  const client = new ContentUnderstandingClassifier(config, credential, {
    delay: async () => {},
    fetchImpl: async (url, options = {}) => {
      calls.push({ url, method: options.method ?? 'GET' });
      if (url.endsWith(`/contentunderstanding/analyzers/${config.classifierAnalyzerId}?api-version=2025-11-01`)) {
        return jsonResponse({
          status: 'ready',
          config: { enableSegment: false, contentCategories: { KOC: {}, PTTEP: {}, other: {} } },
        });
      }
      if (options.method === 'POST') {
        assert.equal(url, `${config.endpoint}/contentunderstanding/analyzers/${config.classifierAnalyzerId}:analyzeBinary?api-version=2025-11-01`);
        return new Response(null, { status: 202, headers: { 'operation-location': opLoc } });
      }
      if (url === opLoc) {
        return jsonResponse({
          status: 'Succeeded',
          result: makeResult({ category: 'KOC', pages: 1, markdown: 'KOC Daily Drilling Report\nOperational Distribution HRS P NP' }),
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  await client.verify();
  const classified = await client.classify(Buffer.from('%PDF-syn'), 1);
  assert.equal(classified.documentType, 'KOC');
  assert.equal(classified.route, 'extract_koc');
  assert.equal(calls.filter(c => c.method === 'POST').length, 1);

  // Ambiguous 500 on POST is uncertain and never retried
  let postAttempts = 0;
  const failing = new ContentUnderstandingClassifier(config, credential, {
    delay: async () => {},
    fetchImpl: async () => { postAttempts += 1; return new Response('err', { status: 500 }); },
  });
  await assert.rejects(
    () => failing.classify(Buffer.from('%PDF-syn'), 1),
    err => err.code === 'classification_rejected' && err.uncertain === true && err.stage === 'classify',
  );
  assert.equal(postAttempts, 1);
});
