import { AppError } from './errors.mjs';
import { sourceRegions } from './grounding.mjs';

const valueKeys = {
  string: 'valueString', date: 'valueDate', time: 'valueTime',
  number: 'valueNumber', integer: 'valueInteger', boolean: 'valueBoolean',
  object: 'valueObject', array: 'valueArray', json: 'valueJson',
};

export function extractTables(result) {
  if (!Array.isArray(result?.contents)) {
    throw new AppError(502, 'invalid_result', 'The analyzer returned an unexpected result format.');
  }
  let count = 0;
  let truncated = false;
  const tables = [];
  const sourceBudget = { remaining: 4000 };
  for (const [index, content] of result.contents.entries()) {
    const rows = [];
    const append = (path, value, confidence, source) => {
      if (count >= 2000) { truncated = true; return; }
      const text = value === null || value === undefined ? 'Not extracted' : String(value);
      if (text.length > 4000 || path.length > 1000) truncated = true;
      rows.push({
        path: path.slice(0, 1000),
        value: text.length > 4000 ? `${text.slice(0, 4000)} [truncated]` : text,
        confidence: typeof confidence === 'number' && Number.isFinite(confidence)
          && confidence >= 0 && confidence <= 1 ? confidence : null,
        ...sourceRegions(source, content, sourceBudget),
      });
      count += 1;
    };
    const visit = (field, path, depth = 0) => {
      if (depth > 20 || count >= 2000) { truncated = true; return; }
      if (!field || typeof field !== 'object' || Array.isArray(field)) {
        append(path, field, null);
        return;
      }
      const value = field[valueKeys[field.type]];
      if (field.type === 'object' && value && typeof value === 'object') {
        append(path, 'Object', field.confidence, field.source);
        for (const [name, child] of Object.entries(value)) visit(child, `${path}.${name}`, depth + 1);
      } else if (field.type === 'array' && Array.isArray(value)) {
        append(path, `${value.length} item${value.length === 1 ? '' : 's'}`, field.confidence, field.source);
        for (const [item, child] of value.entries()) visit(child, `${path}[${item + 1}]`, depth + 1);
      } else if (field.type === 'json' && value !== undefined) {
        append(path, JSON.stringify(value), field.confidence, field.source);
      } else {
        append(path, value, field.confidence, field.source);
      }
    };
    for (const [name, field] of Object.entries(content.fields ?? {})) visit(field, name);
    if (rows.length) tables.push({ name: `Document ${index + 1}`, rows });
    if (count >= 2000) { truncated = true; break; }
  }
  return { tables, truncated, warnings: Array.isArray(result.warnings) && result.warnings.length > 0 };
}
