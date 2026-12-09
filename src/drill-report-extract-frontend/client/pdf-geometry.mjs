export function rotatePoint(x, y, rotation) {
  switch (rotation) {
    case 90: return [1 - y, x];
    case 180: return [1 - x, 1 - y];
    case 270: return [y, 1 - x];
    default: return [x, y];
  }
}

export function overlayPoints(source, page, rotation) {
  // CU documents rendered, top-left inch coordinates, but not PDF box/rotation
  // conventions. Suppress ambiguous native transforms instead of guessing.
  if (page.rotate !== 0 || page.userUnit !== 1 || page.view[0] !== 0 || page.view[1] !== 0
    || source.unit !== 'inch') return null;
  const native = page.getViewport({ scale: 1 });
  if (Math.abs(source.width * 72 - native.width) > 1
    || Math.abs(source.height * 72 - native.height) > 1) return null;
  return [0, 2, 4, 6].map(index => rotatePoint(
    source.polygon[index], source.polygon[index + 1], rotation,
  ).map(value => value * 1000).join(',')).join(' ');
}

export function renderSize(page, availableWidth, zoom, rotation, dpr) {
  const base = page.getViewport({ scale: 1, rotation: (page.rotate + rotation) % 360 });
  if (![base.width, base.height].every(value => Number.isFinite(value) && value > 0)) {
    throw new Error('Unsupported PDF dimensions.');
  }
  const scale = Math.min(Math.max(100, availableWidth) / base.width * zoom,
    2400 / base.width, 3200 / base.height);
  const viewport = page.getViewport({ scale, rotation: (page.rotate + rotation) % 360 });
  const outputScale = Math.min(Math.max(1, dpr || 1), 2,
    Math.sqrt(8_000_000 / (Math.ceil(viewport.width) * Math.ceil(viewport.height))));
  return { viewport, outputScale };
}
