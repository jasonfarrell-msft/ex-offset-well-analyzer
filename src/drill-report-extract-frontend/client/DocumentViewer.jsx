import { useEffect, useRef, useState } from 'react';
import { AnnotationMode, loadLocalPdf } from './pdf-loader.mjs';
import { overlayPoints, renderSize } from './pdf-geometry.mjs';

export function DocumentViewer({ file, regions, selection }) {
  const [document, setDocument] = useState(null);
  const [pageNumber, setPageNumber] = useState(1);
  const [zoom, setZoom] = useState(1);
  const [rotation, setRotation] = useState(0);
  const [width, setWidth] = useState(500);
  const [frame, setFrame] = useState(null);
  const [error, setError] = useState('');
  const [rendering, setRendering] = useState(true);
  const surface = useRef(null);
  const scroll = useRef(null);
  const loader = useRef(null);
  const canvas = useRef(null);

  useEffect(() => {
    let active = true;
    let task;
    setDocument(null);
    setFrame(null);
    setPageNumber(1);
    setError('');
    setRendering(true);
    const timer = setTimeout(() => {
      if (!active) return;
      active = false;
      void task?.destroy();
      setRendering(false);
      setError('The local PDF preview timed out. Extracted fields are still available.');
    }, 15_000);
    async function open() {
      try {
        if (!(file instanceof File) || file.size === 0 || file.size > 2 * 1024 * 1024) {
          throw new Error('Unsupported local file.');
        }
        const bytes = new Uint8Array(await file.arrayBuffer());
        if (!active) return;
        task = loadLocalPdf(bytes);
        loader.current = task;
        const pdf = await task.promise;
        if (!active) return;
        if (pdf.numPages < 1 || pdf.numPages > 62) throw new Error('Unsupported page count.');
        setDocument(pdf);
        clearTimeout(timer);
      } catch {
        if (!active) return;
        clearTimeout(timer);
        void task?.destroy();
        setRendering(false);
        setError('The local PDF preview could not be opened. Use your original in a trusted PDF viewer; extracted fields are still available.');
      }
    }
    void open();
    return () => {
      active = false;
      clearTimeout(timer);
      if (loader.current === task) loader.current = null;
      void task?.destroy();
    };
  }, [file]);

  useEffect(() => {
    const observer = new ResizeObserver(entries => {
      const next = Math.floor(entries[0].contentRect.width);
      if (next > 0) setWidth(next);
    });
    observer.observe(surface.current);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (selection) setPageNumber(selection.source.pageNumber);
  }, [selection]);

  useEffect(() => {
    if (!document || error) return;
    let active = true;
    let render;
    setRendering(true);
    setFrame(null);
    const timer = setTimeout(() => {
      if (!active) return;
      active = false;
      render?.cancel();
      void loader.current?.destroy();
      setRendering(false);
      setError('The local PDF page took too long to render. Extracted fields are still available.');
    }, 15_000);
    async function draw() {
      try {
        const page = await document.getPage(pageNumber);
        if (!active) return;
        const { viewport, outputScale } = renderSize(page, width - 32, zoom, rotation, window.devicePixelRatio);
        const target = window.document.createElement('canvas');
        target.width = Math.floor(viewport.width * outputScale);
        target.height = Math.floor(viewport.height * outputScale);
        render = page.render({
          canvas: target, viewport,
          transform: outputScale === 1 ? null : [outputScale, 0, 0, outputScale, 0, 0],
          annotationMode: AnnotationMode.DISABLE,
        });
        await render.promise;
        if (!active) return;
        canvas.current.width = target.width;
        canvas.current.height = target.height;
        canvas.current.getContext('2d').drawImage(target, 0, 0);
        setFrame({ page, width: viewport.width, height: viewport.height, pageNumber, rotation });
        setRendering(false);
        clearTimeout(timer);
      } catch (reason) {
        if (!active || reason?.name === 'RenderingCancelledException') return;
        clearTimeout(timer);
        void loader.current?.destroy();
        setRendering(false);
        setError('This PDF page could not be rendered safely. Use your original in a trusted PDF viewer; extracted fields are still available.');
      }
    }
    void draw();
    return () => { active = false; clearTimeout(timer); render?.cancel(); };
  }, [document, pageNumber, width, zoom, rotation, error]);

  const outlines = frame && !rendering ? regions.filter(region => region.source.pageNumber === frame.pageNumber)
    .map(region => ({ ...region, points: overlayPoints(region.source, frame.page, frame.rotation) })) : [];
  const mapped = outlines?.filter(region => region.points) ?? [];
  const unsupported = outlines?.some(region => !region.points);

  useEffect(() => {
    if (!frame || rendering) return;
    const chosen = mapped.find(region => region.id === selection?.id && region.regionIndex === selection?.regionIndex);
    if (!chosen) { scroll.current?.scrollTo?.({ top: 0, left: 0 }); return; }
    const pairs = chosen.points.split(' ').map(pair => pair.split(',').map(Number));
    const x = pairs.reduce((sum, pair) => sum + pair[0], 0) / 4000 * frame.width;
    const y = pairs.reduce((sum, pair) => sum + pair[1], 0) / 4000 * frame.height;
    scroll.current?.scrollTo?.({
      left: Math.max(0, x - scroll.current.clientWidth / 2),
      top: Math.max(0, y - scroll.current.clientHeight / 2),
      behavior: 'instant',
    });
  }, [frame, rendering, selection]); // Selection does not rerender the PDF canvas.

  return <section className="document-viewer" aria-label="Original PDF">
    <div className="document-heading"><div><h2>Original document</h2><span>LOCAL PREVIEW / NOT SAVED</span></div>
      <span className="outline-legend"><i aria-hidden="true" /> Captured value</span>
    </div>
    <div className="viewer-toolbar" role="group" aria-label="PDF controls">
      <button type="button" className="viewer-button" aria-label="Previous page" disabled={!document || pageNumber <= 1 || !!error} onClick={() => setPageNumber(value => value - 1)}>&larr;</button>
      <label>Page <select aria-label="PDF page" disabled={!document || !!error} value={pageNumber} onChange={event => setPageNumber(Number(event.target.value))}>
        {Array.from({ length: document?.numPages ?? 1 }, (_, index) => <option key={index} value={index + 1}>{index + 1}</option>)}
      </select> of {document?.numPages ?? '-'}</label>
      <button type="button" className="viewer-button" aria-label="Next page" disabled={!document || pageNumber >= document.numPages || !!error} onClick={() => setPageNumber(value => value + 1)}>&rarr;</button>
      <label className="zoom-control">Zoom <select aria-label="PDF zoom" value={zoom} disabled={!!error} onChange={event => setZoom(Number(event.target.value))}>
        <option value={1}>Fit width</option><option value={1.5}>150%</option><option value={2}>200%</option>
      </select></label>
      <button type="button" className="viewer-button" disabled={!!error} onClick={() => setRotation(value => (value + 90) % 360)} aria-label="Rotate PDF clockwise">Rotate</button>
    </div>
    <div className="pdf-surface" ref={surface}>
      <div className="pdf-scroll" ref={scroll} role="region" tabIndex={0} aria-label="Scrollable original PDF preview" aria-busy={rendering}>
        <div className="pdf-sheet" hidden={!frame || rendering || !!error} style={frame ? { width: frame.width, height: frame.height } : undefined}>
          <canvas ref={canvas} role="img" aria-label={`Original PDF page ${frame?.pageNumber ?? pageNumber}. Visual preview; extracted text is in the field table.`} />
          <svg className="pdf-outlines" viewBox="0 0 1000 1000" preserveAspectRatio="none" aria-hidden="true">
            {mapped.map(region => <polygon key={`${region.id}-${region.regionIndex}`} points={region.points}
              className={selection?.id === region.id ? 'selected-outline' : undefined} />)}
          </svg>
        </div>
        {rendering && !error && <p className="viewer-loading" role="status">Rendering original PDF locally...</p>}
        {error && <p className="error" role="alert">{error}</p>}
      </div>
    </div>
    <p className="viewer-status" role="status" aria-live="polite">
      {!error && !rendering && `Page ${pageNumber} of ${document?.numPages}. ${mapped.length} source outline${mapped.length === 1 ? '' : 's'}. `}
      {selection && <>Selected: <strong>{selection.path}</strong>, source page {selection.source.pageNumber}. </>}
      {unsupported && 'Source locations unavailable on this page: its PDF rotation, crop, units, or dimensions cannot be mapped reliably. '}
      {!error && !rendering && !unsupported && !mapped.length && 'No source locations were returned for this page.'}
    </p>
    <p className="viewer-note">Preview only; PDF text and links are not interactive. Images above 8 megapixels and unsupported PDF features may be omitted. Compare with your original in a trusted viewer if anything appears missing. Outlines show analyzer grounding, not a guarantee of accuracy.</p>
  </section>;
}
