import { useEffect, useMemo, useRef, useState } from 'react';
import { DocumentViewer } from './DocumentViewer.jsx';
import { detectPdfBoundaries, sha256Hex, splitPdfBundle } from './boundary-detection.mjs';

export function confidenceLabel(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1
    ? `${new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format(value * 100)}%`
    : 'Unavailable';
}

export function Results({ result, onSelectSource, selection }) {
  return <div className="results">
    <p>Expand a group to review its fields. Confidence comes from the analyzer; missing scores are unavailable, not zero. Compare values against the original PDF.</p>
    {result.truncated && <p className="notice" role="alert">This result exceeds display limits. Some paths, values, or rows are truncated; this is not a complete report.</p>}
    {result.warnings && <p className="notice" role="alert">The analyzer reported warnings. Review this extraction against the original PDF.</p>}
    {result.tables.length === 0 && <p>No structured fields were extracted from this report.</p>}
    {onSelectSource && <p>Choose a source page to highlight that field. Locations are unavailable when the analyzer did not return valid grounding; no outlines are guessed.</p>}
    {result.tables.map((table, index) => <ResultTable table={table} tableIndex={index} key={index} onSelectSource={onSelectSource} selection={selection} />)}
  </div>;
}

function ResultTable({ table, tableIndex, onSelectSource, selection }) {
  const [expanded, setExpanded] = useState(() => new Set());
  const roots = [];
  const stack = [];
  for (const [index, row] of table.rows.entries()) {
    while (stack.length && !row.path.startsWith(`${stack.at(-1).row.path}.`) && !row.path.startsWith(`${stack.at(-1).row.path}[`)) stack.pop();
    const parent = stack.at(-1);
    const relative = parent ? row.path.slice(parent.row.path.length).replace(/^\./, '') : row.path;
    const node = { row, index, depth: stack.length, children: [], label: /^\[\d+\]$/.test(relative) ? `Item ${relative.slice(1, -1)}` : relative };
    (parent ? parent.children : roots).push(node);
    stack.push(node);
  }
  const visible = [];
  const visit = node => {
    visible.push(node);
    if (expanded.has(node.index)) node.children.forEach(visit);
  };
  roots.forEach(visit);

  function toggle(index) {
    setExpanded(current => {
      const next = new Set(current);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  }

  return <div className="table-section">
    <h2 className="table-title">{table.name}</h2>
    <div className="table-scroll" tabIndex="0" role="region" aria-label={`${table.name} extracted fields`}>
      <table><caption className="sr-only">{table.name}: expandable field groups, values, and confidence</caption>
        <thead><tr><th scope="col">Field / repeated item</th><th scope="col">Extracted value</th><th scope="col">Confidence</th>{onSelectSource && <th scope="col">Source</th>}</tr></thead>
        <tbody>{visible.map(node => <tr key={node.index} className={`${node.children.length ? 'group-row' : ''} ${selection?.id === `${tableIndex}-${node.index}` ? 'selected-row' : ''}`}>
          <th scope="row"><div className="field-name" style={{ '--depth': node.depth }}>
            {node.children.length ? <button className="tree-toggle" type="button" aria-expanded={expanded.has(node.index)}
              aria-label={`${expanded.has(node.index) ? 'Collapse' : 'Expand'} ${node.row.path}`} onClick={() => toggle(node.index)}>
              <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m6 3 5 5-5 5" /></svg><span>{node.label}</span>
            </button> : <span className="field-leaf"><span className="sr-only">{node.row.path === node.label ? '' : `${node.row.path}: `}</span>{node.label}</span>}
          </div></th>
          <td className="field-value">{node.row.value}</td>
          <td className={confidenceLabel(node.row.confidence) === 'Unavailable' ? 'unavailable' : 'confidence'}>{confidenceLabel(node.row.confidence)}</td>
          {onSelectSource && <td className="source-cell">
            {node.row.sources?.length ? node.row.sources.map((source, regionIndex) => <button type="button" className="source-button" key={regionIndex}
              aria-label={`Show ${node.row.path} on page ${source.pageNumber}, region ${regionIndex + 1}`}
              aria-pressed={selection?.id === `${tableIndex}-${node.index}` && selection?.regionIndex === regionIndex}
              onClick={() => onSelectSource({ id: `${tableIndex}-${node.index}`, path: node.row.path, source, regionIndex })}>
              Page {source.pageNumber}<span className="sr-only">, region {regionIndex + 1}</span>
            </button>) : <span className="unavailable">Location unavailable</span>}
            {node.row.sourceIncomplete && <span className="source-incomplete">Some locations unavailable</span>}
          </td>}
        </tr>)}</tbody>
      </table>
    </div>
  </div>;
}

export function resolveClassification(report) {
  const cls = report?.classification;
  if (cls && typeof cls === 'object') {
    if (cls.documentType === 'PTTEP' && cls.route === 'extract_pttep' && cls.structureVerified === true) {
      return {
        documentType: 'PTTEP',
        route: 'extract_pttep',
        tag: 'PTTEP',
        tone: 'pttep',
        supported: true,
        shortReason: null,
        heading: 'PTTEP drilling report',
        summary: 'Verified PTTEP daily drilling report routed through the PTTEP extractor.',
      };
    }
    if (cls.documentType === 'KOC' && cls.route === 'extract_koc' && cls.structureVerified === true) {
      return {
        documentType: 'KOC',
        route: 'extract_koc',
        tag: 'KOC',
        tone: 'koc',
        supported: true,
        shortReason: null,
        heading: 'KOC drilling report',
        summary: 'Verified Kuwait Oil Company (KOC) daily drilling report routed through the KOC analyzer.',
      };
    }
    if (cls.documentType === 'KOC') {
      return {
        documentType: 'KOC',
        route: 'declined',
        tag: 'KOC',
        tone: 'koc',
        supported: false,
        shortReason: 'KOC extraction unavailable',
        heading: 'KOC report — review declined',
        summary: 'Declined at classification: classified as a Kuwait Oil Company (KOC) report, but KOC extraction was not completed. Reviewing, accepting, and publishing are declined.',
      };
    }
    if (cls.documentType === 'other') {
      if (cls.reasonCode === 'conflicting_layout') {
        return {
          documentType: 'other',
          route: 'declined',
          tag: 'Other',
          tone: 'other',
          supported: false,
          shortReason: 'Conflicting KOC/PTTEP layout',
          heading: 'Other / unrecognized report — review declined',
          summary: 'Declined at classification: conflicting KOC and PTTEP layout cues were detected, so extraction was not run.',
        };
      }
      if (cls.reasonCode === 'unverified_pttep_structure') {
        return {
          documentType: 'other',
          route: 'declined',
          tag: 'Other',
          tone: 'other',
          supported: false,
          shortReason: 'PTTEP layout not verified',
          heading: 'Other / unrecognized report — review declined',
          summary: 'Declined at classification: source document layout could not be verified as a PTTEP daily drilling report, so extraction was not run.',
        };
      }
      if (cls.reasonCode === 'unverified_koc_structure') {
        return {
          documentType: 'other',
          route: 'declined',
          tag: 'Other',
          tone: 'other',
          supported: false,
          shortReason: 'KOC layout not verified',
          heading: 'Other / unrecognized report — review declined',
          summary: 'Declined at classification: source document layout could not be verified as a KOC daily drilling report, so extraction was not run.',
        };
      }
      return {
        documentType: 'other',
        route: 'declined',
        tag: 'Other',
        tone: 'other',
        supported: false,
        shortReason: 'Unrecognized format',
        heading: 'Other / unrecognized report — review declined',
        summary: 'Declined at classification: not recognized as a supported PTTEP or KOC daily drilling report, so extraction was not run.',
      };
    }
  }
  if (report?.status === 'failed') {
    return {
      documentType: null,
      route: 'error',
      tag: 'Error',
      tone: 'error',
      supported: false,
      shortReason: null,
      heading: 'Classification or extraction failed',
      summary: report.error || 'The report could not be classified or extracted.',
    };
  }
  if (report?.status === 'queued' || report?.status === 'analyzing' || report?.status === 'stopped') {
    const extractingType = report.stage === 'extracting' ? (cls?.documentType ?? 'PTTEP') : null;
    return {
      documentType: null,
      route: 'pending',
      tag: extractingType ?? 'Pending',
      tone: extractingType === 'KOC' ? 'koc' : extractingType ? 'pttep' : 'pending',
      supported: false,
      shortReason: null,
      heading: extractingType ? `Extracting ${extractingType} report` : 'Classifying report',
      summary: 'Waiting for classification and routing to finish.',
    };
  }
  return {
    documentType: 'other',
    route: 'declined',
    tag: 'Unverified',
    tone: 'other',
    supported: false,
    shortReason: 'Classification unavailable',
    heading: 'Classification unavailable — review declined',
    summary: 'Declined at classification: server document classification is missing or unverified, so extraction was not run.',
  };
}

export function isSupportedReport(report) {
  return report?.status === 'ready' && Boolean(report.result) && resolveClassification(report).supported;
}

export function isOverridableHold(assessment) {
  if (!assessment || assessment.reasonCodes?.includes('assessment_unavailable')) return false;
  return assessment.status === 'needs_review'
    || (assessment.status === 'drilling_evidence' && assessment.fabricEligible !== true);
}

export function resolveAssessment(report) {
  const value = report?.drillHistory;
  if (value && typeof value === 'object' && ['drilling_evidence', 'rig_move_only', 'needs_review'].includes(value.status)
      && typeof value.fabricEligible === 'boolean') {
    const eligible = value.status === 'drilling_evidence' && value.fabricEligible === true;
    return {
      policyVersion: value.policyVersion ?? 1,
      status: value.status,
      reasonCodes: Array.isArray(value.reasonCodes) ? value.reasonCodes : [],
      evidence: Array.isArray(value.evidence) ? value.evidence : [],
      fabricEligible: eligible,
    };
  }
  return {
    policyVersion: 1,
    status: 'needs_review',
    reasonCodes: ['assessment_unavailable'],
    evidence: [],
    fabricEligible: false,
  };
}

const reasonMessages = {
  extraction_truncated: 'Extraction output was truncated and cannot qualify automatically.',
  extraction_warnings: 'The analyzer reported warnings; review before using this report.',
  unexpected_document_count: 'Expected one analyzed document per split report.',
  conflicting_zero_drilling_hours: 'Conflicting evidence: daily total reports zero drilling hours alongside drilling activity.',
  conflicting_activity_evidence: 'Activity classification conflicts with the quoted time-log narrative.',
  conflicting_interval_on_non_drilling_entry: 'A new-hole depth interval appeared on a non-drilling activity entry.',
  invalid_new_hole_interval: 'Reported new-hole measured-depth interval is invalid.',
  invalid_interval_basis_or_unit: 'New-hole interval lacks a consistent measured-depth basis and unit.',
  invalid_drilling_hours: 'Reported daily drilling hours value is out of range.',
  drilling_hours_exceed_period: 'Reported daily drilling hours exceed the stated reporting period.',
  invalid_reporting_period: 'Stated reporting period duration is out of range.',
  invalid_or_missing_grounding: 'A decisive fact is missing valid source grounding in the PDF.',
  uncorroborated_drilling_activity: 'Drilling activity lacks corroborating daily drilling hours or a tied measured-depth interval.',
  missing_drilling_activity_entry: 'Positive drilling hours lack a confirmed current-period drilling activity entry.',
  unclassified_drilling_activity: 'Drilling text was found without an explicit schema activity classification.',
  incomplete_rig_move_coverage: 'Verified rig-move durations do not cover the full stated reporting period.',
  ambiguous_duration_coverage: 'Rig-move durations overlap or conflict with stated timestamps.',
  operations_hours_mismatch: 'Operational distribution hours do not match the stated daily summary period.',
  negative_daily_footage: 'Daily 24-hour footage is negative and requires manual review.',
  invalid_operation_hours: 'One or more operational distribution entries have an invalid duration.',
  invalid_field_type: 'One or more extracted fields have an unexpected data type.',
  invalid_page_count: 'Report page count is outside supported bounds.',
  invalid_rig_move_duration: 'A rig-move entry has a missing or unsupported duration.',
  missing_reporting_period_hours: 'Reporting period hours are missing or ungrounded.',
  non_drilling_activity_requires_review: 'Non-drilling operations require manual review and are not skipped as rig moves.',
  no_activity_entries: 'No time-log activity entries were extracted.',
  insufficient_drilling_evidence: 'Neither confirmed new-hole drilling nor full-period rig move could be established.',
  assessment_unavailable: 'Server policy assessment is unavailable; report is held by default.',
};

export function describeAssessment(assessment) {
  if (assessment.status === 'drilling_evidence' && assessment.fabricEligible) {
    return {
      badge: 'Drilling evidence',
      heading: 'Drilling evidence found',
      summary: 'Eligible for Fabric: confirmed new-hole drilling on the current well with grounded Well ID and report date.',
      tone: 'eligible',
    };
  }
  if (assessment.status === 'drilling_evidence') {
    const missingWell = assessment.reasonCodes.some(code => code.includes('well_id'));
    const missingDate = assessment.reasonCodes.some(code => code.includes('report_date'));
    const detail = missingWell && missingDate
      ? 'Both Well ID and report date are missing or lack valid source grounding.'
      : missingWell ? 'Well ID is missing or lacks valid source grounding.'
        : missingDate ? 'Report date is missing, invalid, or lacks valid source grounding.'
          : 'Required well or date verification is incomplete.';
    return {
      badge: 'Held: missing ID/date',
      heading: 'Drilling evidence found — held: missing or unverified well ID or report date.',
      summary: `${detail} Held by automatic checks unless explicitly accepted by a reviewer.`,
      tone: 'held',
    };
  }
  if (assessment.status === 'rig_move_only') {
    return {
      badge: 'Skip: rig move only',
      heading: 'Skip: rig move only',
      summary: 'Excluded from Fabric: grounded daily total explicitly reports zero drilling hours and grounded rig-move activities cover the full stated reporting period.',
      tone: 'skip',
    };
  }
  const details = assessment.reasonCodes
    .map(code => reasonMessages[code])
    .filter(Boolean);
  return {
    badge: 'Needs review',
    heading: 'Needs review',
    summary: details.length ? details.join(' ') : reasonMessages.insufficient_drilling_evidence,
    tone: 'held',
  };
}

function findEvidenceRegion(result, fieldPath, pageNumber) {
  for (const [tableIndex, table] of (result?.tables ?? []).entries()) {
    for (const [rowIndex, row] of (table.rows ?? []).entries()) {
      if (row.path !== fieldPath || !row.sources?.length) continue;
      let regionIndex = row.sources.findIndex(source => source.pageNumber === pageNumber);
      if (regionIndex < 0) regionIndex = 0;
      return {
        id: `${tableIndex}-${rowIndex}`,
        path: row.path,
        source: row.sources[regionIndex],
        regionIndex,
      };
    }
  }
  return null;
}

function DeclinedReview({ report }) {
  const cls = resolveClassification(report);
  return <div className="review-layout">
    <DocumentViewer file={report.file} regions={[]} selection={null} />
    <section className="review-fields" aria-label="Classification decision">
      <section className={`assessment-panel assessment-declined-${cls.tone}`} aria-label="Report classification decision">
        <div className="assessment-header">
          <span className={`type-tag type-${cls.tone}`}>{cls.tag}</span>
          <span className="assessment-badge assessment-declined">
            {cls.shortReason ? `Declined: ${cls.shortReason}` : 'Review declined'}
          </span>
          <strong>{cls.heading}</strong>
        </div>
        {cls.shortReason && <p className="decline-reason-line"><strong>Decline reason:</strong> {cls.shortReason}</p>}
        <p>{cls.summary}</p>
        <p className="decline-detail">This report was declined during document classification before field extraction (not held for missing drilling data). Original pages {report.startPage}–{report.endPage} remain visible on the left for reference only, and this report cannot be accepted, selected, or sent to Fabric.</p>
      </section>
    </section>
  </div>;
}

function Review({ report, overrideAccepted = false, overrideNote = '', overrideDisabled = false, onToggleOverride, onChangeOverrideNote }) {
  const [selection, setSelection] = useState(null);
  const result = report.result;
  const cls = resolveClassification(report);
  const assessment = resolveAssessment(report);
  const info = describeAssessment(assessment);
  const canOverride = isOverridableHold(assessment);
  const regions = useMemo(() => result.tables.flatMap((table, tableIndex) =>
    table.rows.flatMap((row, rowIndex) => (row.sources ?? []).map((source, regionIndex) => ({
      id: `${tableIndex}-${rowIndex}`, path: row.path, source, regionIndex,
    })))), [result]);
  return <div className="review-layout">
    <DocumentViewer file={report.file} regions={regions} selection={selection} />
    <section className="review-fields" aria-label="Extracted values">
      <section className={`assessment-panel assessment-${overrideAccepted && canOverride ? 'override' : info.tone}`} aria-label="Offset well analysis assessment">
        <div className="assessment-header">
          <span className={`type-tag type-${cls.tone}`}>{cls.tag}</span>
          <span className={`assessment-badge assessment-${info.tone}`}>{info.badge}</span>
          {canOverride && overrideAccepted && <span className="assessment-badge assessment-override">Accepted (override)</span>}
          <strong>{info.heading}</strong>
        </div>
        <p>{info.summary}</p>
        {assessment.evidence.length > 0 && <div className="assessment-evidence" role="group" aria-label="Assessment source links">
          <span className="evidence-label">Source references:</span>
          <div className="evidence-links">
            {assessment.evidence.map((item, index) => {
              const target = findEvidenceRegion(result, item.fieldPath, item.pageNumber);
              const localPage = target?.source?.pageNumber ?? item.pageNumber;
              const bundlePage = Number.isInteger(report.startPage) && Number.isInteger(localPage)
                ? report.startPage + localPage - 1 : null;
              const pageLabel = Number.isInteger(localPage)
                ? (bundlePage !== null ? `Page ${localPage} (bundle p. ${bundlePage})` : `Page ${localPage}`)
                : 'Location unavailable';
              return target ? <button type="button" className="source-button" key={`${item.fieldPath}-${index}`}
                aria-pressed={selection?.id === target.id && selection?.regionIndex === target.regionIndex}
                onClick={() => setSelection(target)}>
                {item.fieldPath}: {pageLabel}
              </button> : <span className="unavailable" key={`${item.fieldPath}-${index}`}>{item.fieldPath}: {pageLabel}</span>;
            })}
          </div>
        </div>}
        {canOverride && onToggleOverride && <div className="override-controls">
          <p className="override-warning">
            {overrideAccepted
              ? 'Reviewer override active: this report can now be sent to Fabric and will record override provenance in Bronze metadata.'
              : 'Automatic checks held this report. Verify the extracted values against the original PDF on the left before accepting it for Fabric.'}
          </p>
          <div className="override-form">
            <label htmlFor={`override-note-${report.reportIndex}`}>Optional reviewer note (max 200 chars)</label>
            <input id={`override-note-${report.reportIndex}`} type="text" maxLength={200} disabled={overrideDisabled}
              value={overrideNote} placeholder="e.g., Verified drilling activity and well ID against PDF"
              onChange={event => onChangeOverrideNote?.(event.target.value)} />
            <button type="button" className={overrideAccepted ? 'secondary' : 'extract override-accept'}
              aria-pressed={overrideAccepted} disabled={overrideDisabled} onClick={onToggleOverride}>
              {overrideAccepted ? 'Undo acceptance' : 'Accept for Fabric'}
            </button>
          </div>
        </div>}
      </section>
      <h2>Extracted values</h2>
      <Results result={result} selection={selection} onSelectSource={setSelection} />
    </section>
  </div>;
}

async function readResponse(response) {
  let body;
  try { body = await response.json(); }
  catch { throw new Error('The server returned an unreadable response. Contact the operator.'); }
  if (!response.ok) {
    const error = new Error(body.error?.message ?? 'The request could not be completed.');
    error.code = body.error?.code;
    throw error;
  }
  return body;
}

function lowConfidence(report) {
  if (report.status !== 'ready' || !report.result) return false;
  return report.result.tables.some(table => table.rows.some(row => row.confidence === null || row.confidence < 0.7));
}

export function App() {
  const [config, setConfig] = useState(null);
  const [file, setFile] = useState(null);
  const [phase, setPhase] = useState('idle');
  const [boundaryStage, setBoundaryStage] = useState('');
  const [error, setError] = useState('');
  const [reports, setReports] = useState([]);
  const [activeReportIndex, setActiveReportIndex] = useState(0);
  const [step, setStep] = useState(1);
  const [processSelections, setProcessSelections] = useState(() => new Set());
  const [overrideAccepted, setOverrideAccepted] = useState(() => new Set());
  const [overrideNotes, setOverrideNotes] = useState({});
  const [processStates, setProcessStates] = useState({});
  const [processRetryable, setProcessRetryable] = useState(() => new Set());
  const [processUncertain, setProcessUncertain] = useState(() => new Set());
  const [processBusy, setProcessBusy] = useState(false);
  const [processError, setProcessError] = useState('');
  const reportsRef = useRef([]);
  const overrideAcceptedRef = useRef(new Set());
  const overrideNotesRef = useRef({});
  const bundleNameRef = useRef('');
  const bundleShaRef = useRef('');
  const batchQueue = useRef([]);
  const batchActive = useRef(0);
  const batchStopped = useRef(false);
  const stepHeading = useRef(null);
  const previousStep = useRef(step);
  const busy = ['inspecting', 'splitting', 'analyzing', 'recovering', 'stopping'].includes(phase);

  useEffect(() => {
    if (previousStep.current !== step) {
      stepHeading.current?.focus({ preventScroll: true });
      window.scrollTo({ top: 0, behavior: 'auto' });
      previousStep.current = step;
    }
  }, [step]);

  useEffect(() => {
    const abort = new AbortController();
    let refreshing = false;
    async function refresh() {
      if (refreshing) return;
      refreshing = true;
      try {
        const response = await fetch('/api/config', {
          signal: AbortSignal.any([abort.signal, AbortSignal.timeout(15_000)]), cache: 'no-store',
        }).then(readResponse);
        if (!abort.signal.aborted) setConfig(response);
      } catch (reason) {
        if (!abort.signal.aborted) setError(`Service availability could not be checked. ${reason.message}`);
      } finally { refreshing = false; }
    }
    void refresh();
    const timer = setInterval(() => void refresh(), 15_000);
    return () => { clearInterval(timer); abort.abort(); };
  }, []);

  function updateReports(next) {
    reportsRef.current = next;
    setReports(next);
  }

  function patchReport(index, patch) {
    const next = reportsRef.current.map((report, reportIndex) => reportIndex === index ? { ...report, ...patch } : report);
    updateReports(next);
  }

  function finishBatch() {
    if (batchActive.current > 0 || batchQueue.current.length > 0) return;
    const completed = reportsRef.current.filter(report => report.status === 'ready' || report.status === 'declined');
    if (completed.length) {
      const eligible = reportsRef.current.filter(report => isSupportedReport(report) && resolveAssessment(report).fabricEligible);
      setProcessSelections(new Set(eligible.map(report => report.reportIndex)));
      setPhase('succeeded');
      setStep(2);
    } else {
      setPhase('failed');
      setError('No reports were classified or extracted successfully. Review the report statuses and retry available analyses.');
    }
  }

  async function analyzeReport(index) {
    const report = reportsRef.current[index];
    patchReport(index, { status: 'analyzing', stage: 'classifying', classification: null, error: '' });
    const abort = new AbortController();
    try {
      const response = await fetch('/api/analyses', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/pdf',
          'X-Drill-Upload': '1',
          'X-Drill-File-Name': encodeURIComponent(report.file.name.slice(0, 180)),
          'X-Drill-Bundle-Name': encodeURIComponent(report.bundleName ?? bundleNameRef.current),
          'X-Drill-Bundle-Sha256': report.bundleSha ?? bundleShaRef.current,
          'X-Drill-Report-Index': String(report.reportIndex),
          'X-Drill-Report-Total': String(report.reportTotal),
          'X-Drill-Report-Label': encodeURIComponent(report.label),
          'X-Drill-Source-Start': String(report.startPage),
          'X-Drill-Source-End': String(report.endPage),
        },
        body: report.file,
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(45_000)]),
      });
      const job = await readResponse(response);
      const deadline = Date.now() + (config?.retentionMs ? config.retentionMs - 30_000 : 14.5 * 60 * 1000);
      while (Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 3000));
        const state = await fetch(`/api/analyses/${job.id}`, {
          signal: AbortSignal.any([abort.signal, AbortSignal.timeout(15_000)]), cache: 'no-store',
        }).then(readResponse);
        if (state.status === 'recovering') setPhase('recovering');
        if (state.status === 'running' || state.status === 'recovering') {
          patchReport(index, { stage: state.stage ?? 'classifying', classification: state.classification ?? null });
        }
        if (state.status === 'succeeded') {
          const cls = state.classification ?? null;
          const verifiedSupported = cls?.structureVerified === true && Boolean(state.result)
            && ((cls.documentType === 'PTTEP' && cls.route === 'extract_pttep')
              || (cls.documentType === 'KOC' && cls.route === 'extract_koc'));
          patchReport(index, {
            status: verifiedSupported ? 'ready' : 'declined',
            stage: 'completed',
            id: job.id,
            classification: cls,
            result: verifiedSupported ? state.result : null,
            drillHistory: verifiedSupported ? (state.drillHistory ?? null) : null,
            error: '',
          });
          return;
        }
        if (state.status === 'failed') {
          const failure = new Error(state.error?.message ?? 'Analysis failed.');
          failure.code = state.error?.code;
          failure.classification = state.classification ?? null;
          throw failure;
        }
      }
      throw new Error('The report result view is expiring. Retry only when the report status allows it.');
    } catch (reason) {
      const networkFailure = reason instanceof TypeError || reason.name === 'TimeoutError';
      const definiteRetryableCode = [
        'analysis_failed', 'classification_failed', 'classification_ambiguous', 'classification_invalid',
        'classification_recovered_extract_skipped', 'stage2_budget_exhausted',
        'pdf_validation_timeout', 'pdf_validator_unavailable',
        'invalid_pdf', 'busy', 'rate_limited', 'usage_limit',
      ].includes(reason.code);
      patchReport(index, {
        status: 'failed',
        stage: 'completed',
        ...(reason.classification ? { classification: reason.classification } : {}),
        retryable: !networkFailure && definiteRetryableCode,
        error: networkFailure ? 'Connection interrupted. The server may still be checking this report.' : reason.message,
      });
    }
  }

  function pumpBatch() {
    if (batchStopped.current) {
      const stopped = batchQueue.current.splice(0);
      const next = reportsRef.current.map((report, index) => stopped.includes(index) && report.status === 'queued'
        ? { ...report, status: 'stopped', error: 'Stopped before analysis.' } : report);
      updateReports(next);
    }
    while (!batchStopped.current && batchQueue.current.length && batchActive.current < 3) {
      const index = batchQueue.current.shift();
      if (reportsRef.current[index]?.status !== 'queued') continue;
      batchActive.current += 1;
      void analyzeReport(index).finally(() => {
        batchActive.current -= 1;
        pumpBatch();
        finishBatch();
      });
    }
    if (batchQueue.current.length === 0 && batchActive.current === 0) finishBatch();
  }

  async function submit(event) {
    event.preventDefault();
    if (!file || !config?.enabled || busy) return;
    setError('');
    setBoundaryStage('');
    if (!file.name.toLowerCase().endsWith('.pdf') || file.size === 0 || file.size > config.maxBytes) {
      setError('Choose a non-empty PDF document of at most 2 MiB.');
      return;
    }
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const splitSource = bytes.slice();
      setPhase('inspecting');
      const sha = await sha256Hex(bytes);
      const bundleName = file.name.slice(0, 180);
      bundleShaRef.current = sha;
      bundleNameRef.current = bundleName;
      const detected = await detectPdfBoundaries(bytes, { onStage: stage => {
        setBoundaryStage(stage);
        setPhase(stage.includes('AI') ? 'inspecting' : 'inspecting');
      } });
      setBoundaryStage(`Splitting ${detected.reports.length} report${detected.reports.length === 1 ? '' : 's'}...`);
      setPhase('splitting');
      const split = await splitPdfBundle(splitSource, detected.reports);
      const next = split.map((report, index) => ({
        ...report,
        bundleName,
        bundleSha: sha,
        reportIndex: index + 1,
        reportTotal: split.length,
        status: 'queued',
        stage: 'queued',
        classification: null,
        result: null,
        drillHistory: null,
        error: '',
      }));
      updateReports(next);
      setActiveReportIndex(0);
      setProcessSelections(new Set());
      overrideAcceptedRef.current = new Set();
      setOverrideAccepted(new Set());
      overrideNotesRef.current = {};
      setOverrideNotes({});
      setProcessStates({});
      setProcessRetryable(new Set());
      setProcessUncertain(new Set());
      batchQueue.current = next.map((_, index) => index);
      batchActive.current = 0;
      batchStopped.current = false;
      setPhase('analyzing');
      pumpBatch();
    } catch (reason) {
      updateReports([]);
      setPhase('failed');
      setError(reason.message || 'The PDF could not be inspected safely. No reports were analyzed.');
    }
  }

  function stopRemaining() {
    batchStopped.current = true;
    const stoppedIndexes = [...batchQueue.current];
    batchQueue.current = [];
    const next = reportsRef.current.map((report, index) => stoppedIndexes.includes(index) && report.status === 'queued'
      ? { ...report, status: 'stopped', error: 'Stopped before analysis.' } : report);
    updateReports(next);
    setPhase('stopping');
  }

  function retryReport(index) {
    if (batchStopped.current) batchStopped.current = false;
    patchReport(index, { status: 'queued', error: '' });
    if (!batchQueue.current.includes(index)) batchQueue.current.push(index);
    setPhase('analyzing');
    pumpBatch();
  }

  function startAnother() {
    batchQueue.current = [];
    batchActive.current = 0;
    batchStopped.current = false;
    updateReports([]);
    setActiveReportIndex(0);
    setFile(null);
    setError('');
    setBoundaryStage('');
    setProcessSelections(new Set());
    overrideAcceptedRef.current = new Set();
    setOverrideAccepted(new Set());
    overrideNotesRef.current = {};
    setOverrideNotes({});
    setProcessStates({});
    setProcessRetryable(new Set());
    setProcessUncertain(new Set());
    setProcessError('');
    bundleShaRef.current = '';
    bundleNameRef.current = '';
    setPhase('idle');
    setStep(1);
  }

  function toggleOverride(reportIndex) {
    const nextAccepted = new Set(overrideAcceptedRef.current);
    const adding = !nextAccepted.has(reportIndex);
    if (adding) nextAccepted.add(reportIndex);
    else nextAccepted.delete(reportIndex);
    overrideAcceptedRef.current = nextAccepted;
    setOverrideAccepted(nextAccepted);
    setProcessSelections(current => {
      const next = new Set(current);
      if (adding) next.add(reportIndex);
      else next.delete(reportIndex);
      return next;
    });
  }

  function updateOverrideNote(reportIndex, value) {
    const cleaned = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 200);
    const next = { ...overrideNotesRef.current, [reportIndex]: cleaned };
    overrideNotesRef.current = next;
    setOverrideNotes(next);
  }

  function isReportEligible(report, acceptedSet = overrideAccepted) {
    if (!isSupportedReport(report) || processStates[report.reportIndex] === 'ineligible') return false;
    const assessment = resolveAssessment(report);
    if (assessment.fabricEligible) return true;
    return isOverridableHold(assessment) && acceptedSet.has(report.reportIndex);
  }

  async function processSelected(indices, advanceOnComplete) {
    if (!config?.processingEnabled || processBusy) return;
    const eligibleIndices = indices.filter(index => {
      const report = reportsRef.current[index];
      return isReportEligible(report, overrideAcceptedRef.current);
    });
    if (!eligibleIndices.length) return;
    setProcessBusy(true);
    setProcessError('');
    let uncertainFailure = false;
    let failedCount = 0;
    let ineligibleCount = 0;
    let savedCount = 0;
    for (const index of eligibleIndices) {
      const reportIndex = reportsRef.current[index]?.reportIndex;
      setProcessStates(current => ({ ...current, [reportIndex]: 'processing' }));
      setProcessRetryable(current => {
        const next = new Set(current);
        next.delete(reportIndex);
        return next;
      });
      setProcessUncertain(current => {
        const next = new Set(current);
        next.delete(reportIndex);
        return next;
      });
      const report = reportsRef.current[index];
      if (!report?.result) continue;
      const assessment = resolveAssessment(report);
      const needsOverride = !assessment.fabricEligible && isOverridableHold(assessment)
        && overrideAcceptedRef.current.has(reportIndex);
      const cleanNote = (overrideNotesRef.current[reportIndex] ?? '')
        .replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200);
      const payload = {
        analysisId: report.id,
        data: report.result,
        ...(needsOverride ? { allowNeedsReviewOverride: true } : {}),
        ...(needsOverride && cleanNote ? { overrideNote: cleanNote } : {}),
      };
      try {
        const response = await fetch('/api/process', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Drill-Process': '1' },
          body: JSON.stringify(payload),
          signal: AbortSignal.any([AbortSignal.timeout(65_000)]),
        });
        let completed;
        try { completed = await response.json(); }
        catch {
          uncertainFailure = true;
          failedCount += 1;
          setProcessUncertain(current => new Set([...current, reportIndex]));
          setProcessStates(current => ({ ...current, [reportIndex]: 'failed' }));
          continue;
        }
        if (!response.ok || completed.status !== 'succeeded') {
          if (completed?.error?.message) setProcessError(completed.error.message);
          if (response.status === 422 || ['report_not_eligible', 'report_type_not_supported'].includes(completed?.error?.code)) {
            // Policy rejection is definitely not sent, not an uncertain write.
            ineligibleCount += 1;
            const nextOverrides = new Set(overrideAcceptedRef.current);
            nextOverrides.delete(reportIndex);
            overrideAcceptedRef.current = nextOverrides;
            setOverrideAccepted(nextOverrides);
            setProcessSelections(current => {
              const next = new Set(current);
              next.delete(reportIndex);
              return next;
            });
            setProcessStates(current => ({ ...current, [reportIndex]: 'ineligible' }));
          } else {
            failedCount += 1;
            const uncertainProcessCode = ['processing_failed', 'processing_conflict', 'process_timeout', 'process_interrupted'].includes(completed?.error?.code);
            const definiteRetryableCode = [
              'fabric_unavailable', 'fabric_config_invalid', 'fabric_credential_unavailable',
              'processing_unavailable', 'busy', 'rate_limited', 'usage_limit',
            ].includes(completed?.error?.code);
            if (uncertainProcessCode) setProcessUncertain(current => new Set([...current, reportIndex]));
            else if (definiteRetryableCode) {
              setProcessRetryable(current => new Set([...current, reportIndex]));
            } else {
              setProcessUncertain(current => new Set([...current, reportIndex]));
            }
            setProcessStates(current => ({ ...current, [reportIndex]: 'failed' }));
          }
        } else {
          savedCount += 1;
          setProcessRetryable(current => {
            const next = new Set(current);
            next.delete(reportIndex);
            return next;
          });
          setProcessStates(current => ({ ...current, [reportIndex]: 'saved' }));
        }
      } catch {
        uncertainFailure = true;
        failedCount += 1;
        setProcessUncertain(current => new Set([...current, reportIndex]));
        setProcessStates(current => ({ ...current, [reportIndex]: 'failed' }));
      }
    }
    setProcessBusy(false);
    if (uncertainFailure) setProcessError('A processing response could not be confirmed. Do not resubmit uncertain items.');
    if (advanceOnComplete && failedCount === 0 && ineligibleCount === 0 && savedCount === eligibleIndices.length) {
      setPhase('complete');
      setStep(4);
    }
  }

  function processReport() {
    const selected = [...processSelections]
      .map(reportIndex => reportsRef.current.findIndex(report => report.reportIndex === reportIndex))
      .filter(index => {
        if (index < 0) return false;
        const report = reportsRef.current[index];
        return isReportEligible(report, overrideAcceptedRef.current);
      });
    if (!selected.length) return;
    setPhase('processing');
    void processSelected(selected, true);
  }

  const readyReports = reports.filter(report => isSupportedReport(report));
  const declinedReports = reports.filter(report => report.status === 'declined');
  const reviewableReports = reports.filter(report => isSupportedReport(report) || report.status === 'declined');
  const eligibleReports = readyReports.filter(report => isReportEligible(report));
  const activeReport = reports[activeReportIndex];
  const completedCount = reviewableReports.length;
  const analyzedCount = completedCount + reports.filter(report => report.status === 'failed').length;
  const processReady = eligibleReports.filter(report => processSelections.has(report.reportIndex));
  const selectedQuarantined = processReady.some(report => processUncertain.has(report.reportIndex));

  let savedCount = 0;
  let overriddenSavedCount = 0;
  let declinedCount = 0;
  let policySkipCount = 0;
  let heldCount = 0;
  let deselectedCount = 0;
  let failedCount = 0;
  for (const report of reports) {
    if (report.status === 'declined') {
      declinedCount += 1;
      continue;
    }
    if (!isSupportedReport(report)) {
      if (['failed', 'stopped'].includes(report.status)) failedCount += 1;
      continue;
    }
    const pState = processStates[report.reportIndex];
    const assessment = resolveAssessment(report);
    const acceptedOverride = !assessment.fabricEligible && isOverridableHold(assessment) && overrideAccepted.has(report.reportIndex);
    if (pState === 'saved') {
      savedCount += 1;
      if (acceptedOverride) overriddenSavedCount += 1;
    } else if (pState === 'failed') failedCount += 1;
    else if (pState === 'ineligible') heldCount += 1;
    else if (assessment.status === 'rig_move_only') policySkipCount += 1;
    else if (!assessment.fabricEligible && !acceptedOverride) heldCount += 1;
    else deselectedCount += 1;
  }

  return <main className={step === 2 ? 'review-workspace' : undefined}>
    <header className="masthead"><span className="brand-mark" aria-hidden="true">DR</span><span>WELL HISTORY <span className="brand-divider">/</span> DOCUMENT WORKSPACE</span><span className="demo-badge">PREVIEW</span></header>
    <ol className="steps" aria-label="Report steps">
      {['Upload & extract', 'Review results', 'Process', 'Complete'].map((label, index) => <li key={label}
        aria-current={step === index + 1 ? 'step' : undefined} className={step > index + 1 ? 'completed' : undefined}>
        <span className="step-number" aria-hidden="true">{String(index + 1).padStart(2, '0')}</span><span>{label}</span>
      </li>)}
    </ol>

    {step === 1 && <>
      <section className="hero"><span className="eyebrow">FROM REPORT TO REVIEW</span><h1>Your drill reports.<br /><span>Clearly extracted.</span></h1>
        <p>Upload a PDF and the app will detect, split, and extract every drill report automatically.</p>
      </section>
      <section className="upload-card" aria-labelledby="upload-heading">
        <div className="section-heading"><div><h2 id="upload-heading" ref={stepHeading} tabIndex={-1}>Choose a drill report bundle</h2>
          <p>PDF only. Up to 62 pages and 2 MiB. Encrypted and unreadable PDFs are not supported.</p></div></div>
        <form onSubmit={submit} aria-label="Upload drill report" aria-busy={busy}>
          <label className="file-label" htmlFor="report">Report PDF</label>
          <input id="report" type="file" accept=".pdf,application/pdf" disabled={busy || !config?.enabled}
            onChange={event => { setFile(event.target.files?.[0] ?? null); setError(''); updateReports([]); setPhase('idle'); }} />
          <p className="privacy">Only upload documents you are authorized to share with Azure Content Understanding and the configured Fabric destination. Original PDFs are not saved by this app. Process sends complete extracted data only after review.</p>
          <button className="extract" type="submit" disabled={!file || !config?.enabled || busy}>
            {phase === 'inspecting' ? 'Inspecting document...' : phase === 'splitting' ? 'Splitting reports...' : busy ? 'Analyzing report...' : 'Extract report'}
          </button>
        </form>
        <div role="status" aria-live="polite" aria-atomic="true" className={busy ? 'busy-panel' : 'status'}>
          {!config && !error && 'Connecting to the extraction service...'}
          {config && !config.enabled && 'Uploads are paused or the analyzer is unavailable. Contact the operator.'}
          {busy && <>
            <div className="busy-heading"><span className="busy-spinner" aria-hidden="true" />
              <div><strong>{boundaryStage || 'Inspecting document boundaries...'}</strong>
                <p>Reports are submitted in bounded groups of three. Keep this page open.</p></div>
            </div>
            {reports.length > 1 && <div className="batch-progress"><strong>{completedCount} of {reports.length} reports analyzed</strong>
              <div className="progress-track" aria-hidden="true"><span style={{ width: `${Math.round((analyzedCount / reports.length) * 100)}%` }} /></div>
              <button type="button" className="secondary" onClick={stopRemaining} disabled={batchStopped.current}>Stop remaining</button>
            </div>}
          </>}
          {!busy && reports.length > 0 && <strong>{completedCount} of {reports.length} reports analyzed</strong>}
        </div>
        {reports.length > 0 && <ol className="report-progress" aria-label="Report extraction progress">
          {reports.map((report, index) => {
            const cls = resolveClassification(report);
            const stageLabel = report.status === 'ready' ? 'Ready'
              : report.status === 'declined' ? 'Declined'
                : report.status === 'analyzing' ? (report.stage === 'extracting' ? 'Extracting' : 'Classifying')
                  : report.status === 'failed' ? 'Failed'
                    : report.status === 'stopped' ? 'Stopped' : 'Queued';
            return <li key={`${report.reportIndex}-${report.startPage}-${report.endPage}`} className={`progress-${report.status}`}>
              <div><strong>{report.label}</strong><span>Pages {report.startPage}–{report.endPage}</span></div>
              <div className="progress-badges">
                <span className={`type-tag type-${cls.tone}`}>{cls.tag}</span>
                <span className="progress-badge">{stageLabel}</span>
              </div>
              {report.status === 'failed' && report.retryable && <button type="button" className="secondary" onClick={() => retryReport(index)}>Retry</button>}
              {report.status === 'declined' && cls.shortReason && <small className="progress-decline-reason">Decline reason: {cls.shortReason} — {cls.summary}</small>}
              {report.error && <small>{report.error}</small>}
            </li>;
          })}
        </ol>}
        {error && <div className="error" role="alert">{error}</div>}
      </section>
    </>}

    {step === 2 && reviewableReports.length > 0 && <section className="review-card" aria-labelledby="review-heading">
      <span className="eyebrow">STEP 2 / CHECK THE EXTRACTIONS</span>
      <h1 className="step-title" id="review-heading" ref={stepHeading} tabIndex={-1}>Review results</h1>
      <p className="report-context">{file?.name}</p>
      {readyReports.length === 0 && <div className="notice" role="status">
        <strong>{reports.some(report => report.status === 'failed') ? 'No supported drilling reports ready' : 'Review declined for all reports'}</strong>
        <p>{reports.some(report => report.status === 'failed')
          ? 'Unrecognized or declined reports cannot be accepted, and failed reports must be retried from Step 1.'
          : 'Every report in this submission was classified as other (unrecognized/unsupported) or declined. Unsupported reports cannot be accepted or sent to Process.'}</p>
      </div>}
      {readyReports.length > 0 && declinedReports.length > 0 && <div className="notice" role="status">
        <strong>Mixed report types detected</strong>
        <p>Unrecognized or unsupported reports are declined and excluded from acceptance. Continuing will carry only eligible PTTEP and KOC reports to Process.</p>
      </div>}
      <div className="report-tabs" role="tablist" aria-label="Drill reports">
        {reports.map((report, index) => {
          const cls = resolveClassification(report);
          const assessment = isSupportedReport(report) ? resolveAssessment(report) : null;
          const info = assessment ? describeAssessment(assessment) : null;
          const acceptedOverride = Boolean(assessment && isOverridableHold(assessment) && overrideAccepted.has(report.reportIndex));
          return <button type="button" role="tab"
            key={`${report.reportIndex}-${report.startPage}`} id={`report-tab-${index}`} aria-controls={`report-panel-${index}`}
            aria-selected={activeReportIndex === index} tabIndex={activeReportIndex === index ? 0 : -1}
            className={activeReportIndex === index ? 'active' : ''}
            onClick={() => setActiveReportIndex(index)} onKeyDown={event => {
              if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
              event.preventDefault();
              const next = event.key === 'Home' ? 0 : event.key === 'End' ? reports.length - 1
                : (activeReportIndex + (event.key === 'ArrowRight' ? 1 : -1) + reports.length) % reports.length;
              setActiveReportIndex(next);
              document.getElementById(`report-tab-${next}`)?.focus();
            }}>
            <span>{report.label}</span>
            <span className={`type-tag type-${cls.tone}`}>{cls.tag}</span>
            <small>Pages {report.startPage}–{report.endPage}</small>
            <span className={`status-badge ${report.status}`}>{report.status}</span>
            {info && (acceptedOverride
              ? <span className="assessment-badge assessment-override">Accepted (override)</span>
              : <span className={`assessment-badge assessment-${info.tone}`}>{info.badge}</span>)}
            {report.status === 'declined' && <span className="assessment-badge assessment-declined">{cls.shortReason ? `Declined: ${cls.shortReason}` : 'Review declined'}</span>}
            {lowConfidence(report) && <span className="low-confidence">Low confidence</span>}
          </button>;
        })}
      </div>
      {isSupportedReport(activeReport) ? <div role="tabpanel" id={`report-panel-${activeReportIndex}`} aria-labelledby={`report-tab-${activeReportIndex}`}>
        <Review key={activeReport.reportIndex} report={activeReport}
          overrideAccepted={overrideAccepted.has(activeReport.reportIndex)}
          overrideNote={overrideNotes[activeReport.reportIndex] ?? ''}
          overrideDisabled={processStates[activeReport.reportIndex] === 'saved'
            || processStates[activeReport.reportIndex] === 'ineligible'
            || processUncertain.has(activeReport.reportIndex)}
          onToggleOverride={() => toggleOverride(activeReport.reportIndex)}
          onChangeOverrideNote={value => updateOverrideNote(activeReport.reportIndex, value)} />
      </div> : activeReport?.status === 'declined' ? <div role="tabpanel" id={`report-panel-${activeReportIndex}`} aria-labelledby={`report-tab-${activeReportIndex}`}>
        <DeclinedReview key={activeReport.reportIndex} report={activeReport} />
      </div> : <div role="tabpanel" className="error" id={`report-panel-${activeReportIndex}`} aria-labelledby={`report-tab-${activeReportIndex}`}>
        {activeReport?.error || 'This report could not be classified or extracted successfully. Retry it from Step 1 or choose another tab.'}
      </div>}
      <div className="step-actions">
        <button className="secondary" onClick={startAnother}>Choose another bundle</button>
        <button className="extract" disabled={readyReports.length === 0} onClick={() => setStep(3)}>Looks good <span aria-hidden="true">&rarr;</span></button>
      </div>
    </section>}

    {step === 3 && readyReports.length > 0 && <section className="review-card" aria-labelledby="process-heading">
      <span className="eyebrow">STEP 3 / NEXT ACTION</span>
      <h1 className="step-title" id="process-heading" ref={stepHeading} tabIndex={-1}>Process reports</h1>
      <p className="report-context">{file?.name}</p>
      {eligibleReports.length === 0 && <div className="notice" role="status">
        <strong>No reports eligible for Fabric</strong>
        <p>Every reviewed report is declined, skipped as rig move only, or held for review. Return to Review to inspect source evidence or explicitly accept held reports for Fabric, or choose another bundle.</p>
      </div>}
      <div className="process-selection-toolbar">
        <strong>{processReady.length} of {eligibleReports.length} eligible selected</strong>
        <button type="button" className="secondary" disabled={processBusy || eligibleReports.length === 0} onClick={() => setProcessSelections(new Set(eligibleReports.map(report => report.reportIndex)))}>Select all</button>
        <button type="button" className="secondary" disabled={processBusy || processSelections.size === 0} onClick={() => setProcessSelections(new Set())}>Clear</button>
      </div>
      <fieldset className="process-list" disabled={processBusy}>
        <legend className="sr-only">Reports to process</legend>
        {reviewableReports.map(report => {
          const cls = resolveClassification(report);
          const isDeclinedType = !isSupportedReport(report);
          const assessment = isDeclinedType ? null : resolveAssessment(report);
          const info = assessment ? describeAssessment(assessment) : null;
          const pState = processStates[report.reportIndex];
          const rejectedByServer = pState === 'ineligible';
          const acceptedOverride = Boolean(!isDeclinedType && !assessment.fabricEligible && isOverridableHold(assessment) && overrideAccepted.has(report.reportIndex) && !rejectedByServer);
          const isEligible = !isDeclinedType && !rejectedByServer && (assessment.fabricEligible || acceptedOverride);
          const badgeTone = isDeclinedType ? 'declined' : rejectedByServer ? 'held' : info.tone;
          const badgeText = isDeclinedType
            ? (cls.shortReason ? `Declined: ${cls.shortReason}` : 'Review declined')
            : rejectedByServer ? 'Held by policy' : info.badge;
          const ineligibleReason = isDeclinedType ? cls.summary
            : rejectedByServer ? 'Held by server policy: report is not eligible for Fabric.'
              : info.summary;
          const noteText = (overrideNotes[report.reportIndex] ?? '').trim();
          const statusLabel = isDeclinedType ? 'Declined'
            : rejectedByServer ? 'Held by policy'
              : pState ? pState
                : isEligible ? 'Pending'
                  : assessment.status === 'rig_move_only' ? 'Skipped' : 'Held';
          return <div className={`process-row ${isEligible ? '' : 'process-row-ineligible'}`} key={report.reportIndex}>
            <label>
              <input type="checkbox" disabled={!isEligible} checked={isEligible && processSelections.has(report.reportIndex)}
                onChange={event => setProcessSelections(current => {
                  const next = new Set(current);
                  if (event.target.checked) next.add(report.reportIndex); else next.delete(report.reportIndex);
                  return next;
                })} />
              <span>
                <strong>{report.label}</strong>
                <small>Pages {report.startPage}–{report.endPage}</small>
                <span className="process-badges">
                  <span className={`type-tag type-${cls.tone}`}>{cls.tag}</span>
                  {acceptedOverride && <span className="assessment-badge assessment-override">Accepted (override)</span>}
                  <span className={`assessment-badge assessment-${badgeTone}`}>{badgeText}</span>
                </span>
                {acceptedOverride && <small className="override-reason">Original hold: {info.summary}{noteText ? ` Reviewer note: ${noteText}` : ''}</small>}
                {!isEligible && <small className="ineligible-reason">{ineligibleReason}</small>}
              </span>
            </label>
            <span className={`process-status ${isDeclinedType ? 'declined' : (pState ?? (isEligible ? 'pending' : info.tone))}`}>{statusLabel}</span>
            {pState === 'failed' && processRetryable.has(report.reportIndex) && isEligible && <button type="button" className="secondary"
              onClick={() => { const index = reportsRef.current.findIndex(item => item.reportIndex === report.reportIndex);
                void processSelected([index], false); }}>Retry</button>}
            {!isDeclinedType && <details className="process-inspection" open>
              <summary>Inspect extracted table</summary>
              <Results result={report.result} />
            </details>}
          </div>;
        })}
      </fieldset>
      <div className="process-area" aria-busy={processBusy}>
        <button className="process" disabled={!config?.processingEnabled || processBusy || processReady.length === 0 || selectedQuarantined}
          onClick={processReport}>{processBusy ? 'Processing...' : 'Process'}</button>
        <p id="process-help">{config?.processingEnabled
          ? 'Save each selected eligible report as one Bronze JSON file in the Fabric Lakehouse Files/bronze/ folder. Original PDFs are not sent.'
          : 'Fabric processing is not configured or is temporarily unavailable. No data has been sent to Fabric.'}</p>
        {selectedQuarantined && <p className="error" role="alert">A processing outcome is uncertain. This report is quarantined and cannot be resubmitted through this page.</p>}
        {processBusy && <div className="busy-panel" role="status" aria-live="polite">
          <div className="busy-heading"><span className="busy-spinner" aria-hidden="true" />
            <div><strong>Processing selected reports</strong><p>Sending the extracted data to Fabric. Saving each report individually. Keep this page open.</p></div>
          </div>
        </div>}
        {processError && <div className="error" role="alert">{processError}</div>}
      </div>
      <div className="step-actions">
        <button className="secondary" disabled={processBusy} onClick={() => setStep(2)}>Back to review</button>
        <button className="secondary" disabled={processBusy} onClick={startAnother}>Choose another bundle</button>
      </div>
    </section>}

    {step === 4 && <section className="review-card" aria-labelledby="complete-heading">
      <span className="eyebrow">PART 4 / COMPLETE</span>
      <h1 className="step-title" id="complete-heading" ref={stepHeading} tabIndex={-1}>Complete</h1>
      <div className="review-complete" role="status"><strong>Report processed successfully</strong>
        <p>Selected eligible reports were saved individually in the Fabric Lakehouse Bronze folder.</p>
        {overriddenSavedCount > 0 && <p>{overriddenSavedCount} of {savedCount} saved report{savedCount === 1 ? '' : 's'} included explicit reviewer approval (override provenance recorded in Bronze metadata).</p>}
      </div>
      <div className="completion-summary">
        <div><strong>{savedCount}</strong><span>Saved</span></div>
        <div><strong>{declinedCount}</strong><span>Declined</span></div>
        <div><strong>{policySkipCount}</strong><span>Policy skips</span></div>
        <div><strong>{heldCount}</strong><span>Held</span></div>
        <div><strong>{deselectedCount}</strong><span>User-deselected</span></div>
        <div><strong>{failedCount}</strong><span>Failed</span></div>
      </div>
      {failedCount > 0 && <p className="error" role="alert">One or more reports were not saved. Return to Step 3 to retry eligible saved-process failures.</p>}
      <div className="step-actions"><button className="extract" onClick={startAnother}>Process another document</button></div>
    </section>}
    <footer>Anonymous demonstration. Shared usage limits apply and reset on service restart; they are not a spending cap. Extraction is for review, not operational drilling decisions.</footer>
  </main>;
}
