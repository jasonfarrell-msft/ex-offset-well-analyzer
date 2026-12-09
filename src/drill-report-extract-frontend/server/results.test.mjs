import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractTables } from './results.mjs';

test('preserves nested/repeated values and independent confidence including zero', () => {
  const result = extractTables({ contents: [{ fields: {
    Runs: { type: 'array', confidence: 0.8, valueArray: [
      { type: 'object', valueObject: {
        Number: { type: 'integer', valueInteger: 0, confidence: 0 },
        Active: { type: 'boolean', valueBoolean: false },
        Missing: { type: 'string' },
      } },
      { type: 'object', confidence: 0.9, valueObject: {
        Number: { type: 'integer', valueInteger: 2, confidence: 1.2 },
      } },
    ] },
  } }] });
  assert.deepEqual(result.tables[0].rows, [
    { path: 'Runs', value: '2 items', confidence: 0.8 },
    { path: 'Runs[1]', value: 'Object', confidence: null },
    { path: 'Runs[1].Number', value: '0', confidence: 0 },
    { path: 'Runs[1].Active', value: 'false', confidence: null },
    { path: 'Runs[1].Missing', value: 'Not extracted', confidence: null },
    { path: 'Runs[2]', value: 'Object', confidence: 0.9 },
    { path: 'Runs[2].Number', value: '2', confidence: null },
  ].map(row => ({ ...row, sources: [] })));
});

test('marks oversized values and excess rows as incomplete without inventing fields', () => {
  const fields = Object.fromEntries(Array.from({ length: 2005 }, (_, i) => [`Field${i}`, { type: 'string', valueString: 'x'.repeat(i === 0 ? 5000 : 1) }]));
  const result = extractTables({ contents: [{ fields }] });
  assert.equal(result.truncated, true);
  assert.equal(result.tables[0].rows.length, 2000);
  assert.match(result.tables[0].rows[0].value, /\[truncated\]$/);
  assert.throws(() => extractTables({}), { code: 'invalid_result' });
});
