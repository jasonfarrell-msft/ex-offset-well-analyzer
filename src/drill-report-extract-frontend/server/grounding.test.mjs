import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractTables } from './results.mjs';
import { sourceRegions } from './grounding.mjs';

const content = { unit: 'inch', pages: [
  { pageNumber: 1, width: 8, height: 10 }, { pageNumber: 2, width: 10, height: 8 },
] };
const regions = (source, document = content, remaining = 4000) => sourceRegions(source, document, { remaining });

test('maps documented CU polygons and bounding boxes across absolute page numbers', () => {
  const { sources } = regions('D(1,2,1,6,1,6,3,2,3); D (2,1,2,3,4)');
  assert.deepEqual(sources, [
    { pageNumber: 1, polygon: [.25, .1, .75, .1, .75, .3, .25, .3], width: 8, height: 10, unit: 'inch' },
    { pageNumber: 2, polygon: [.1, .25, .4, .25, .4, .75, .1, .75], width: 10, height: 8, unit: 'inch' },
  ]);
  assert.equal(regions('D(2,1,2,3,4)', { ...content, startPageNumber: 2, pages: [content.pages[1]] }).sources[0].pageNumber, 2);
});

test('supports absolute grounding through page 62 and rejects page 63', () => {
  const document = { unit: 'inch', pages: [{ pageNumber: 62, width: 8, height: 10 }] };
  assert.equal(regions('D(62,1,2,3,4)', document).sources[0].pageNumber, 62);
  assert.equal(regions('D(63,1,2,3,4)', document).sources.length, 0);
});

test('does not invent sources from missing grounding, metadata, units, invalid or ambiguous geometry', () => {
  assert.deepEqual(regions(undefined), { sources: [] });
  for (const source of [
    'D(0,1,2,3,4)', 'D(3,1,2,3,4)', 'D(1,,2,3,4)', 'D(1,1,2,-3,4)',
    'D(1,-1,2,3,4)', 'D(1,1,2,30,4)', 'D(1,1,2,0,4)', 'D(1,1,2,Infinity,4)',
    'D(1,0,0,2,2,0,2,2,0)', 'D(1,0,0,1,0,2,0,3,0)', 'D(1,0,0,1,1) trailing',
  ]) {
    assert.deepEqual(regions(source), { sources: [], sourceIncomplete: true }, source);
  }
  for (const document of [
    { ...content, unit: undefined }, { ...content, unit: 'meter' }, { ...content, pages: [] },
    { ...content, pages: [content.pages[0], content.pages[0]] },
    { ...content, pages: [null, 1, 'invalid'] },
    { ...content, pages: [{ pageNumber: 1, width: NaN, height: 10 }] },
  ]) assert.equal(regions('D(1,1,2,3,4)', document).sources.length, 0);
});

test('bounds source input, region count and global geometry with explicit partial disclosure', () => {
  assert.deepEqual(regions('D'.repeat(16385)), { sources: [], sourceIncomplete: true });
  const source = Array(40).fill('D(1,1,2,3,4)').join(';');
  assert.equal(regions(source).sources.length, 32);
  assert.equal(regions(source).sourceIncomplete, true);
  assert.equal(regions(source, content, 2).sources.length, 2);
  const mixed = regions('invalid;D(2,1,2,3,4)');
  assert.equal(mixed.sourceIncomplete, true);
  assert.equal(mixed.sources[0].pageNumber, 2);
});

test('preserves independent field grounding through nested normalization without borrowing parent locations', () => {
  const result = extractTables({ contents: [{ ...content, fields: {
    Report: { type: 'object', source: 'D(1,1,2,3,4)', confidence: .9, valueObject: {
      Missing: { type: 'string', valueString: 'No grounding' },
      Runs: { type: 'array', valueArray: [{ type: 'string', valueString: 'Grounded', source: 'D(2,1,2,3,4)', confidence: 0 }] },
    } },
  } }, { ...content, fields: { Report: { type: 'string', valueString: 'Other document', source: 'D(1,0,0,1,1)' } } }] });
  const rows = result.tables[0].rows;
  assert.equal(rows[0].sources[0].pageNumber, 1);
  assert.deepEqual(rows[1].sources, []);
  assert.deepEqual(rows[2].sources, []);
  assert.equal(rows[3].sources[0].pageNumber, 2);
  assert.equal(rows[3].confidence, 0);
  assert.deepEqual(result.tables[1].rows[0].sources[0].polygon, [0, 0, .125, 0, .125, .1, 0, .1]);
});
