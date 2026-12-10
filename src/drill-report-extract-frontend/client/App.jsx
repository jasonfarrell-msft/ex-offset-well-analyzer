import { useEffect, useMemo, useRef, useState } from 'react';
import { DocumentViewer } from './DocumentViewer.jsx';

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
    while (stack.length && !row.path.startsWith(`${stack.at(-1).row.path}.`)
      && !row.path.startsWith(`${stack.at(-1).row.path}[`)) stack.pop();
    const parent = stack.at(-1);
    const relative = parent ? row.path.slice(parent.row.path.length).replace(/^\./, '') : row.path;
    const node = {
      row, index, depth: stack.length, children: [],
      label: /^\[\d+\]$/.test(relative) ? `Item ${relative.slice(1, -1)}` : relative,
    };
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
            <th scope="row" title={node.row.path}>
              <div className="field-name" style={{ '--depth': node.depth }}>
                {node.children.length ? <button className="tree-toggle" type="button"
                  aria-expanded={expanded.has(node.index)}
                  aria-label={`${expanded.has(node.index) ? 'Collapse' : 'Expand'} ${node.row.path}`}
                  onClick={() => toggle(node.index)}>
                  <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m6 3 5 5-5 5" /></svg>
                  <span>{node.label}</span>
                </button> : <span className="field-leaf"><span className="sr-only">{node.row.path === node.label ? '' : `${node.row.path}: `}</span>{node.label}</span>}
              </div>
            </th>
            <td className="field-value">{node.row.value}</td>
            <td className={confidenceLabel(node.row.confidence) === 'Unavailable' ? 'unavailable' : 'confidence'}>{confidenceLabel(node.row.confidence)}</td>
            {onSelectSource && <td className="source-cell">
              {node.row.sources?.length ? node.row.sources.map((source, regionIndex) => <button
                type="button" className="source-button" key={regionIndex}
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

function Review({ result, file }) {
  const [selection, setSelection] = useState(null);
  const regions = useMemo(() => result.tables.flatMap((table, tableIndex) =>
    table.rows.flatMap((row, rowIndex) => (row.sources ?? []).map((source, regionIndex) => ({
      id: `${tableIndex}-${rowIndex}`, path: row.path, source, regionIndex,
    })))), [result]);
  return <div className="review-layout">
    <DocumentViewer file={file} regions={regions} selection={selection} />
    <section className="review-fields" aria-label="Extracted values"><h2>Extracted values</h2>
      <Results result={result} selection={selection} onSelectSource={setSelection} />
    </section>
  </div>;
}

async function readResponse(response) {
  let body;
  try { body = await response.json(); }
  catch { throw new Error('The server returned an unreadable response. Contact the operator.'); }
  if (!response.ok) throw new Error(body.error?.message ?? 'The request could not be completed.');
  return body;
}

export function App() {
  const [config, setConfig] = useState(null);
  const [file, setFile] = useState(null);
  const [phase, setPhase] = useState('idle');
  const [error, setError] = useState('');
  const [analysis, setAnalysis] = useState(null);
  const [processError, setProcessError] = useState('');
  const [processUncertain, setProcessUncertain] = useState(false);
  const result = analysis?.result;
  const [step, setStep] = useState(1);
  const controller = useRef(null);
  const stepHeading = useRef(null);
  const previousStep = useRef(step);
  const busy = ['uploading', 'analyzing', 'recovering'].includes(phase);
  const processing = phase === 'processing';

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
      } catch (error) {
        if (!abort.signal.aborted) setError(`Service availability could not be checked. ${error.message}`);
      } finally { refreshing = false; }
    }
    void refresh();
    const timer = setInterval(() => void refresh(), 15_000);
    return () => { clearInterval(timer); abort.abort(); controller.current?.abort(); };
  }, []);

  async function submit(event) {
    event.preventDefault();
    if (!file || !config?.enabled || busy || controller.current) return;
    setError('');
    setAnalysis(null);
    if (!file.name.toLowerCase().endsWith('.pdf') || file.size === 0 || file.size > config.maxBytes) {
      setError('Choose a non-empty PDF document of at most 2 MiB.');
      return;
    }
    const abort = new AbortController();
    const submittedFile = file;
    controller.current = abort;
    setPhase('uploading');
    let postStarted = false;
    try {
      postStarted = true;
      const response = await fetch('/api/analyses', {
        method: 'POST', headers: {
          'Content-Type': 'application/pdf', 'X-Drill-Upload': '1',
          'X-Drill-File-Name': encodeURIComponent(file.name.slice(0, 180).toWellFormed()),
        },
        body: file, signal: AbortSignal.any([abort.signal, AbortSignal.timeout(30_000)]),
      });
      const job = await readResponse(response);
      setPhase('analyzing');
      const deadline = Date.now() + (config.pollTimeoutMs ?? 14.5 * 60 * 1000);
      while (Date.now() < deadline && !abort.signal.aborted) {
        await new Promise(resolve => setTimeout(resolve, 3000));
        if (abort.signal.aborted) return;
        const state = await fetch(`/api/analyses/${job.id}`, {
          signal: AbortSignal.any([abort.signal, AbortSignal.timeout(15_000)]), cache: 'no-store',
        }).then(readResponse);
        if (state.status === 'recovering') setPhase('recovering');
        if (state.status === 'succeeded') {
          if (controller.current !== abort || abort.signal.aborted) return;
          setAnalysis({ id: job.id, result: state.result, file: submittedFile });
          setPhase('succeeded');
          setStep(2);
          return;
        }
        if (state.status === 'failed') throw new Error(state.error?.message ?? 'Analysis failed.');
      }
      throw new Error('This result view is expiring. The server will continue checking the existing analysis before accepting another upload. Do not automatically resubmit this report.');
    } catch (error) {
      if (!abort.signal.aborted) {
        const networkFailure = error instanceof TypeError || error.name === 'TimeoutError';
        setError(networkFailure && postStarted
          ? 'The connection was interrupted. Analysis may have started; do not automatically retry. Contact the operator.'
          : error.message);
        setPhase('failed');
      }
    } finally {
      if (controller.current === abort) controller.current = null;
    }
  }

  function startAnother() {
    setAnalysis(null);
    setFile(null);
    setError('');
    setPhase('idle');
    setProcessError('');
    setProcessUncertain(false);
    setStep(1);
  }

  async function processReport() {
    if (!analysis?.id || !config?.processingEnabled || controller.current || processing || processUncertain) return;
    const abort = new AbortController();
    controller.current = abort;
    setPhase('processing');
    setProcessError('');
    try {
      const response = await fetch('/api/process', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Drill-Process': '1' },
        body: JSON.stringify({ analysisId: analysis.id, data: analysis.result }),
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(65_000)]),
      });
      let completed;
      try { completed = await response.json(); }
      catch {
        setProcessUncertain(true);
        throw new Error('The processing response could not be read. Processing may have completed. Do not resubmit; contact the operator.');
      }
      if (!response.ok) throw new Error(completed.error?.message ?? 'Processing could not be confirmed. Contact the operator.');
      if (completed.status !== 'succeeded') {
        setProcessUncertain(true);
        throw new Error('The server did not confirm processing. Do not resubmit; contact the operator.');
      }
      if (abort.signal.aborted || controller.current !== abort) return;
      setPhase('complete');
      setStep(4);
    } catch (error) {
      if (!abort.signal.aborted) {
        const uncertain = error instanceof TypeError || error.name === 'TimeoutError';
        if (uncertain) setProcessUncertain(true);
        setProcessError(uncertain
          ? 'The connection was interrupted. Processing may have completed. Do not resubmit this report; contact the operator.'
          : error.message);
        setPhase('process-failed');
      }
    } finally {
      if (controller.current === abort) controller.current = null;
    }
  }

  return <main className={step === 2 ? 'review-workspace' : undefined}>
    <header className="masthead"><span className="brand-mark" aria-hidden="true">DR</span><span>WELL HISTORY <span className="brand-divider">/</span> DOCUMENT WORKSPACE</span><span className="demo-badge">PREVIEW</span></header>
    <ol className="steps" aria-label="Report steps">
      {['Upload & extract', 'Review results', 'Process', 'Complete'].map((label, index) => <li key={label}
        aria-current={step === index + 1 ? 'step' : undefined} className={step > index + 1 ? 'completed' : undefined}>
        <span className="step-number" aria-hidden="true">{String(index + 1).padStart(2, '0')}</span><span>{label}</span>
      </li>)}
    </ol>
    {step === 1 && <><section className="hero"><span className="eyebrow">FROM REPORT TO REVIEW</span><h1>Your drill report.<br /><span>Clearly extracted.</span></h1>
      <p>Upload a PDF to review its structured fields, repeated records, and available confidence scores in one place.</p>
    </section>
    <section className="upload-card" aria-labelledby="upload-heading">
      <div className="section-heading"><div><h2 id="upload-heading" ref={stepHeading} tabIndex={-1}>Choose a drill report</h2><p>PDF only. Up to 2 MiB and {config?.maxPages ?? 10} pages. Encrypted files are not supported.</p></div></div>
      <form onSubmit={submit} aria-label="Upload drill report" aria-busy={busy}>
        <label className="file-label" htmlFor="report">Report PDF</label>
        <input id="report" type="file" accept=".pdf,application/pdf" disabled={busy || !config?.enabled}
          onChange={event => { setFile(event.target.files?.[0] ?? null); setError(''); setAnalysis(null); setPhase('idle'); }} />
        <p className="privacy">Only upload documents you are authorized to share with Azure Content Understanding and the configured Fabric destination. Original PDFs are not saved by this app. The complete analyzer result, extracted values, and source-file metadata are sent to Fabric only when you choose Process. Microsoft may retain processing data for up to 24 hours; processing can be global. Temporary server-side results expire after 15 minutes or a restart. Already displayed values remain in this tab until you choose another report, reload, or close it.</p>
        <button className="extract" type="submit" disabled={!file || !config?.enabled || busy}>
          {phase === 'uploading' ? 'Uploading PDF...' : busy ? 'Extracting report...' : 'Extract report'}
        </button>
      </form>
      <div role="status" aria-live="polite" aria-atomic="true" className={busy ? 'busy-panel' : 'status'}>
        {!config && !error && 'Connecting to the extraction service...'}
        {config && !config.enabled && (config.uploads === 'recovering'
          ? 'The previous analysis is still being checked. Uploads will reopen automatically only after its completion is confirmed.'
          : 'Uploads are paused or the analyzer is unavailable. Contact the operator.')}
        {busy && <>
          <div className="busy-heading"><span className="busy-spinner" aria-hidden="true" />
            <div><strong>{phase === 'uploading' ? 'Uploading and validating your PDF' : 'Extracting your report'}</strong>
              <p>{phase === 'uploading' ? 'Checking your document before extraction. Please keep this page open.'
                : phase === 'recovering' ? 'The analysis is taking longer than expected. Checking the same operation without uploading or charging for another analysis.'
                  : 'Content Understanding is extracting fields. Complex reports can take more than five minutes. No need to submit again.'}</p>
            </div>
          </div>
          <div className="busy-track" aria-hidden="true"><span /></div>
          <ol className="busy-stages" aria-label="Analysis stages">
            <li className={phase === 'uploading' ? 'active' : 'complete'}>Upload & validate</li>
            <li className={phase !== 'uploading' ? 'active' : undefined}>Extract fields</li>
            <li>Ready to review</li>
          </ol>
        </>}
      </div>
      {error && <div className="error" role="alert">{error}</div>}
    </section></>}
    {step === 2 && result && <section className="review-card" aria-labelledby="review-heading">
      <span className="eyebrow">STEP 2 / CHECK THE EXTRACTION</span>
      <h1 className="step-title" id="review-heading" ref={stepHeading} tabIndex={-1}>Review results</h1>
      <p className="report-context">{analysis.file.name}</p>
      <Review result={result} file={analysis.file} />
      <div className="step-actions">
        <button className="secondary" onClick={startAnother}>Choose another report</button>
        <button className="extract" onClick={() => setStep(3)}>Looks good <span aria-hidden="true">&rarr;</span></button>
      </div>
    </section>}
    {step === 3 && result && <section className="review-card" aria-labelledby="process-heading">
      <span className="eyebrow">STEP 3 / NEXT ACTION</span>
      <h1 className="step-title" id="process-heading" ref={stepHeading} tabIndex={-1}>Process report</h1>
      <p className="report-context">{analysis.file.name}</p>
      <div className="review-complete"><strong>Review complete</strong>
        <p>{result.tables.reduce((total, table) => total + table.rows.length, 0)} extracted rows ready for the next step.</p>
      </div>
      <Results result={result} />
      <div className="process-area" aria-busy={processing}>
        <button className="process" disabled={!config?.processingEnabled || processing || processUncertain}
          onClick={processReport} aria-describedby="process-help">{processing ? 'Processing...' : 'Process'}</button>
        <p id="process-help">{config?.processingEnabled
          ? 'Save the complete analyzer result, extracted values, and source-file metadata as JSON in the Fabric Lakehouse Files/bronze/ folder. The original PDF is not sent. Process within 15 minutes of extraction.'
          : 'Fabric processing is not configured or is temporarily unavailable. No data has been sent to Fabric.'}</p>
        {processing && <div className="busy-panel" role="status" aria-live="polite">
          <div className="busy-heading"><span className="busy-spinner" aria-hidden="true" />
            <div><strong>Processing your report</strong><p>Sending the extracted data to Fabric. Keep this page open; do not submit again.</p></div>
          </div>
          <div className="busy-track" aria-hidden="true"><span /></div>
        </div>}
        {processError && <div className="error" role="alert">{processError}</div>}
      </div>
      <div className="step-actions">
        <button className="secondary" disabled={processing} onClick={() => setStep(2)}>Back to review</button>
        <button className="secondary" disabled={processing} onClick={startAnother}>Choose another report</button>
      </div>
    </section>}
    {step === 4 && <section className="review-card" aria-labelledby="complete-heading">
      <span className="eyebrow">PART 4 / COMPLETE</span>
      <h1 className="step-title" id="complete-heading" ref={stepHeading} tabIndex={-1}>Complete</h1>
      <div className="review-complete" role="status"><strong>Report processed successfully</strong>
        <p>The extracted data and source-file metadata were saved as JSON in the Fabric Lakehouse Files/bronze/ folder. The original PDF was not saved.</p>
      </div>
      <div className="step-actions"><button className="extract" onClick={startAnother}>Process another document</button></div>
    </section>}
    <footer>Anonymous demonstration. Shared usage limits apply and reset on service restart; they are not a spending cap. Extraction is for review, not operational drilling decisions.</footer>
  </main>;
}
