const number = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;

export function sourceRegions(source, content, budget) {
  const sources = [];
  if (typeof source !== 'string' || !source.trim()) return { sources };
  if (source.length > 16384) return { sources, sourceIncomplete: true };
  const pages = new Map();
  for (const page of (Array.isArray(content.pages) ? content.pages : []).slice(0, 100)) {
    if (!page || typeof page !== 'object') continue;
    if (pages.has(page.pageNumber)) pages.set(page.pageNumber, null);
    else pages.set(page.pageNumber, page);
  }
  const parts = source.split(';');
  let sourceIncomplete = parts.length > 32;
  for (const part of parts.slice(0, 32)) {
    const match = /^\s*D\s*\(([^()]*)\)\s*$/.exec(part);
    const tokens = match?.[1].split(',').map(token => token.trim());
    if (!tokens || ![5, 9].includes(tokens.length) || !tokens.every(token => number.test(token))) {
      sourceIncomplete = true;
      continue;
    }
    const [pageNumber, ...coordinates] = tokens.map(Number);
    const page = pages.get(pageNumber);
    if (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > 62 || !page
      || !['inch', 'pixel'].includes(content.unit)
      || !Number.isFinite(page.width) || page.width <= 0
      || !Number.isFinite(page.height) || page.height <= 0) {
      sourceIncomplete = true;
      continue;
    }
    let polygon = coordinates;
    if (coordinates.length === 4) {
      const [x, y, width, height] = coordinates;
      if (width <= 0 || height <= 0) { sourceIncomplete = true; continue; }
      polygon = [x, y, x + width, y, x + width, y + height, x, y + height];
    }
    polygon = polygon.map((value, index) => value / (index % 2 ? page.height : page.width));
    const points = [0, 2, 4, 6].map(index => polygon.slice(index, index + 2));
    const crosses = points.map(([x, y], i) => {
      const [bx, by] = points[(i + 1) % 4];
      const [cx, cy] = points[(i + 2) % 4];
      return (bx - x) * (cy - by) - (by - y) * (cx - bx);
    });
    if (polygon.some(value => !Number.isFinite(value) || value < 0 || value > 1)
      || !(crosses.every(value => value > 1e-12) || crosses.every(value => value < -1e-12))
      || budget.remaining <= 0) {
      sourceIncomplete = true;
      continue;
    }
    sources.push({ pageNumber, polygon, width: page.width, height: page.height, unit: content.unit });
    budget.remaining -= 1;
  }
  return { sources, ...(sourceIncomplete ? { sourceIncomplete: true } : {}) };
}
