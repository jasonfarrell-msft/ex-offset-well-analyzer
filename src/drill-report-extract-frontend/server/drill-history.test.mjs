import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { extractTables } from './results.mjs';
import { assessDrillHistory, describesPerformedNewHoleDrilling, describesRigMoveActivity, parseMeasuredDepthUnit } from './drill-history.mjs';

const box = (page = 1, y = 1) => `D(${page},0.5,${y},3,0.4)`;
const str = (value, page = 1, y = 1, confidence = 0.95, source = box(page, y)) => ({
  type: 'string', valueString: value, confidence, ...(source !== undefined ? { source } : {}),
});
const num = (value, page = 1, y = 1, confidence = 0.95, source = box(page, y)) => ({
  type: 'number', valueNumber: value, confidence, ...(source !== undefined ? { source } : {}),
});
const date = (value, page = 1, y = 1, confidence = 0.95, source = box(page, y)) => ({
  type: 'date', valueDate: value, confidence, ...(source !== undefined ? { source } : {}),
});
const time = (value, page = 1, y = 1, confidence = 0.95, source = box(page, y)) => ({
  type: 'time', valueTime: value, confidence, ...(source !== undefined ? { source } : {}),
});

function commentEntry({
  kind, comment, durationValue, durationUnit = 'hrs', start, end, interval,
  page = 1, y = 2, confidence = 0.92, source = undefined, kindSource = undefined, commentSource = undefined,
} = {}) {
  const s = source !== undefined ? source : box(page, y);
  const valueObject = {};
  if (start !== undefined) valueObject.start_time = time(start, page, y, confidence, s);
  if (end !== undefined) valueObject.end_time = time(end, page, y, confidence, s);
  if (comment !== undefined) valueObject.comment = str(comment, page, y, confidence, commentSource !== undefined ? commentSource : s);
  if (kind !== undefined) valueObject.activity_kind = str(kind, page, y, confidence, kindSource !== undefined ? kindSource : s);
  if (durationValue !== undefined) valueObject.duration_value = num(durationValue, page, y, confidence, s);
  if (durationUnit !== undefined && durationValue !== undefined) valueObject.duration_unit = str(durationUnit, page, y, confidence, s);
  if (interval) {
    const iv = {};
    if (interval.from !== undefined) iv.from_md = num(interval.from, page, y + 0.5, confidence, interval.fromSource !== undefined ? interval.fromSource : s);
    if (interval.to !== undefined) iv.to_md = num(interval.to, page, y + 0.5, confidence, interval.toSource !== undefined ? interval.toSource : s);
    if (interval.unit !== undefined) iv.unit = str(interval.unit, page, y + 0.5, confidence, interval.unitSource !== undefined ? interval.unitSource : s);
    valueObject.new_hole_interval = { type: 'object', valueObject: iv };
  }
  return { type: 'object', valueObject };
}

function makeRaw(fields, { pages = 2, warnings = [] } = {}) {
  return {
    contents: [{
      unit: 'inch',
      pages: Array.from({ length: pages }, (_, i) => ({ pageNumber: i + 1, width: 8.5, height: 11 })),
      fields,
    }],
    ...(warnings.length ? { warnings } : {}),
  };
}

function assess(raw, pageCount = 2, extractedOverride = null) {
  const extracted = extractedOverride ?? extractTables(raw);
  return assessDrillHistory(raw, extracted, pageCount);
}

test('v5 candidate analyzer definition preserves all 13 baseline v4 fields and adds grounded optional review fields', () => {
  const candidatePath = fileURLToPath(new URL('../analyzers/drill_report_extraction_complete_v5_candidate.json', import.meta.url));
  const candidate = JSON.parse(readFileSync(candidatePath, 'utf8'));
  for (const forbidden of ['analyzerId', 'status', 'createdAt', 'lastModifiedAt', 'supportedModels', 'warnings']) {
    assert.equal(Object.hasOwn(candidate, forbidden), false, `Must omit read-only ${forbidden}`);
  }
  assert.equal(Object.hasOwn(candidate.config, 'workflow'), false);
  assert.equal(candidate.config.chartFormat, 'chartJs');
  assert.equal(candidate.baseAnalyzerId, 'prebuilt-document');
  assert.equal(candidate.processingLocation, 'geography');
  const fields = candidate.fieldSchema.fields;
  for (const baseline of [
    'field_name', 'branch_name', 'start_depth', 'rig', 'slot_name', 'rkb_to_msl',
    'company_rep', 'casing', 'midnight_depth', 'penetration', 'comments', 'survey_data', 'well_id',
  ]) {
    assert.ok(fields[baseline], `Missing baseline field ${baseline}`);
  }
  assert.equal(fields.report_date.type, 'date');
  assert.equal(fields.report_date.method, 'extract');
  assert.equal(fields.report_date.estimateSourceAndConfidence, true);
  assert.equal(fields.reported_drilling_hours.type, 'number');
  assert.equal(fields.reported_drilling_hours.estimateSourceAndConfidence, true);
  assert.equal(fields.reporting_period_hours.type, 'number');
  assert.equal(fields.reporting_period_hours.estimateSourceAndConfidence, true);
  const commentProps = fields.comments.items.properties;
  assert.equal(commentProps.activity_kind.method, 'classify');
  assert.deepEqual(commentProps.activity_kind.enum, ['new_formation_drilling', 'rig_move', 'other', 'unknown']);
  assert.equal(commentProps.activity_kind.estimateSourceAndConfidence, true);
  assert.deepEqual(Object.keys(commentProps.new_hole_interval.properties).sort(), ['from_md', 'to_md', 'unit']);
  for (const prop of Object.values(commentProps.new_hole_interval.properties)) {
    assert.equal(prop.estimateSourceAndConfidence, true);
  }
});

test('Layout A active drilling day (BG-1633 pages 23-24 style, 15.5 hrs) qualifies and is Fabric-eligible', () => {
  const raw = makeRaw({
    well_id: str('SYN-BG-1633', 1, 0.8),
    report_date: date('2026-06-15', 1, 1.1),
    reported_drilling_hours: num(15.5, 1, 1.8),
    reporting_period_hours: num(24, 1, 2.0),
    rig: str('SYN-RIG-01', 1, 1.4, 0.12), // non-decisive low confidence
    comments: {
      type: 'array',
      valueArray: [
        commentEntry({ kind: 'other', comment: 'Circulate and condition mud', durationValue: 8.5, start: '00:00', end: '08:30', page: 1, y: 3 }),
        commentEntry({ kind: 'new_formation_drilling', comment: 'Drilled 8-1/2" hole from 2100 mMD to 2280 mMD', durationValue: 15.5, start: '08:30', end: '24:00', page: 2, y: 3 }),
      ],
    },
  }, { pages: 2 });
  const result = assess(raw, 2);
  assert.equal(result.policyVersion, 1);
  assert.equal(result.status, 'drilling_evidence');
  assert.equal(result.fabricEligible, true);
  assert.ok(result.reasonCodes.includes('drilling_corroborated_by_daily_hours'));
  assert.ok(result.evidence.some(e => e.fieldPath === 'reported_drilling_hours' && e.pageNumber === 1));
  assert.ok(result.evidence.some(e => e.fieldPath === 'comments[2].comment' && e.pageNumber === 2));
  assert.ok(result.evidence.some(e => e.fieldPath === 'well_id' && e.pageNumber === 1));
  assert.ok(result.evidence.some(e => e.fieldPath === 'report_date' && e.pageNumber === 1));
});

test('Layout B active drilling with multi-page time-log continuation and interval corroboration qualifies', () => {
  const raw = makeRaw({
    well_id: str('SYN-PT-09', 1, 0.7),
    report_date: date('2026-07-29', 1, 1.0),
    casing: { type: 'object', valueObject: { outside_diameter_value: num(9.625, 1, 2.0, null) } }, // null confidence on non-decisive field
    comments: {
      type: 'array',
      valueArray: [
        commentEntry({ kind: 'other', comment: 'Pick up BHA and RIH to shoe', durationValue: 6, start: '00:00', end: '06:00', page: 1, y: 5 }),
        commentEntry({
          kind: 'new_formation_drilling',
          comment: 'Rotary and slide drilling 12-1/4" intermediate section from 1450 mMD to 1690 mMD',
          durationValue: 18, start: '06:00', end: '24:00',
          interval: { from: 1450, to: 1690, unit: 'mMD' },
          page: 3, y: 2, confidence: 0.35, // non-decisive low confidence does not suppress valid grounded drilling
        }),
      ],
    },
  }, { pages: 3 });
  const result = assess(raw, 3);
  assert.equal(result.status, 'drilling_evidence');
  assert.equal(result.fabricEligible, true);
  assert.ok(result.reasonCodes.includes('drilling_corroborated_by_new_hole_interval'));
  assert.ok(result.evidence.some(e => e.fieldPath === 'comments[2].comment' && e.pageNumber === 3));
  assert.ok(result.evidence.some(e => e.fieldPath === 'comments[2].new_hole_interval.to_md' && e.pageNumber === 3));
});

test('mixed rig-move and drilling day qualifies (moving the rig earlier is not a veto)', () => {
  const raw = makeRaw({
    well_id: str('SYN-MIX-01', 1, 0.8),
    report_date: date('2026-08-01', 1, 1.1),
    reported_drilling_hours: num(10, 1, 1.6),
    reporting_period_hours: num(24, 1, 1.9),
    comments: {
      type: 'array',
      valueArray: [
        commentEntry({ kind: 'rig_move', comment: 'Skidded rig to slot A-2 and rigged up', durationValue: 14, start: '00:00', end: '14:00', page: 1, y: 3 }),
        commentEntry({ kind: 'new_formation_drilling', comment: 'Spudded well and drilled 17-1/2" surface hole from 0 ftMD to 420 ftMD', durationValue: 10, start: '14:00', end: '24:00', interval: { from: 0, to: 420, unit: 'ftMD' }, page: 2, y: 3 }),
      ],
    },
  }, { pages: 2 });
  const result = assess(raw, 2);
  assert.equal(result.status, 'drilling_evidence');
  assert.equal(result.fabricEligible, true);
});

test('confirmed rig-move-only day (BG-1633 pages 1-2 style) skips despite positive static/target depths', () => {
  const raw = makeRaw({
    well_id: str('SYN-BG-1633', 1, 0.8),
    report_date: date('2026-06-01', 1, 1.1),
    reported_drilling_hours: num(0, 1, 1.8),
    reporting_period_hours: num(24, 1, 2.0),
    // Static/target depths must NOT cause false drilling or block rig_move_only.
    start_depth: { type: 'object', valueObject: { value: num(2450, 1, 2.5), unit: str('mMD', 1, 2.5) } },
    midnight_depth: { type: 'object', valueObject: { measured_depth_value: num(2450, 1, 2.8), measured_depth_unit: str('mMD', 1, 2.8) } },
    comments: {
      type: 'array',
      valueArray: [
        commentEntry({ kind: 'rig_move', comment: 'Jack down rig and tow to new platform location', durationValue: 12, start: '00:00', end: '12:00', page: 1, y: 4 }),
        commentEntry({ kind: 'rig_move', comment: 'Position rig over slot and preload legs; target depth 3200 mMD', durationValue: 720, durationUnit: 'min', start: '12:00', end: '24:00', page: 2, y: 2 }),
      ],
    },
  }, { pages: 2 });
  const result = assess(raw, 2);
  assert.equal(result.status, 'rig_move_only');
  assert.equal(result.fabricEligible, false);
  assert.deepEqual(result.reasonCodes, ['rig_move_only_confirmed']);
  assert.ok(result.evidence.some(e => e.fieldPath === 'reported_drilling_hours' && e.pageNumber === 1));
  assert.ok(result.evidence.some(e => e.fieldPath === 'comments[2].comment' && e.pageNumber === 2));
});

test('holds partial rig-move coverage, duplicate move entries, overlapping intervals, and misclassified non-move work', () => {
  // Partial coverage: 18h / 24h
  const partial = makeRaw({
    reported_drilling_hours: num(0, 1, 1),
    reporting_period_hours: num(24, 1, 1.3),
    comments: { type: 'array', valueArray: [
      commentEntry({ kind: 'rig_move', comment: 'Towing rig to location', durationValue: 18, start: '00:00', end: '18:00', page: 1, y: 3 }),
    ] },
  });
  assert.equal(assess(partial).status, 'needs_review');
  assert.ok(assess(partial).reasonCodes.includes('incomplete_rig_move_coverage'));

  // Duplicate 12h entry must NOT be double-counted to 24h!
  const duplicated = makeRaw({
    reported_drilling_hours: num(0, 1, 1),
    reporting_period_hours: num(24, 1, 1.3),
    comments: { type: 'array', valueArray: [
      commentEntry({ kind: 'rig_move', comment: 'Skidding rig to slot B', durationValue: 12, start: '00:00', end: '12:00', page: 1, y: 3 }),
      commentEntry({ kind: 'rig_move', comment: 'Skidding rig to slot B', durationValue: 12, start: '00:00', end: '12:00', page: 1, y: 3 }),
    ] },
  });
  assert.equal(assess(duplicated).status, 'needs_review');
  assert.ok(assess(duplicated).reasonCodes.includes('incomplete_rig_move_coverage'));

  // Overlapping intervals
  const overlapping = makeRaw({
    reported_drilling_hours: num(0, 1, 1),
    reporting_period_hours: num(24, 1, 1.3),
    comments: { type: 'array', valueArray: [
      commentEntry({ kind: 'rig_move', comment: 'Jack down rig', durationValue: 14, start: '00:00', end: '14:00', page: 1, y: 3 }),
      commentEntry({ kind: 'rig_move', comment: 'Tow rig to location', durationValue: 10, start: '10:00', end: '20:00', page: 1, y: 4 }),
    ] },
  });
  assert.equal(assess(overlapping).status, 'needs_review');
  assert.ok(assess(overlapping).reasonCodes.includes('ambiguous_duration_coverage'));

  // Misclassified rig_move on casing/standby work
  const misclassified = makeRaw({
    reported_drilling_hours: num(0, 1, 1),
    reporting_period_hours: num(24, 1, 1.3),
    comments: { type: 'array', valueArray: [
      commentEntry({ kind: 'rig_move', comment: 'Ran 9-5/8" casing and cemented', durationValue: 24, start: '00:00', end: '24:00', page: 1, y: 3 }),
    ] },
  });
  assert.equal(assess(misclassified).status, 'needs_review');
  assert.ok(assess(misclassified).reasonCodes.includes('conflicting_activity_evidence'));

  // Casing/survey/standby-only day (activity_kind: 'other') holds, never skipped as rig move
  const casingDay = makeRaw({
    reported_drilling_hours: num(0, 1, 1),
    reporting_period_hours: num(24, 1, 1.3),
    comments: { type: 'array', valueArray: [
      commentEntry({ kind: 'other', comment: 'Ran 9-5/8" casing and ran directional gyro survey', durationValue: 24, start: '00:00', end: '24:00', page: 1, y: 3 }),
    ] },
  });
  const casingRes = assess(casingDay);
  assert.equal(casingRes.status, 'needs_review');
  assert.equal(casingRes.fabricEligible, false);
});

test('rejects reaming-only, cement drill-out without new formation, planned depth, and conflicting zero', () => {
  // Reaming-only mislabeled as new_formation_drilling
  const reaming = makeRaw({
    well_id: str('SYN-W1', 1, 0.8),
    report_date: date('2026-06-10', 1, 1.0),
    reported_drilling_hours: num(8, 1, 1.5),
    comments: { type: 'array', valueArray: [
      commentEntry({ kind: 'new_formation_drilling', comment: 'Back-reamed and washed 8-1/2" hole from 1500 mMD to 1650 mMD', interval: { from: 1500, to: 1650, unit: 'mMD' }, page: 1, y: 3 }),
    ] },
  });
  assert.equal(assess(reaming).status, 'needs_review');
  assert.equal(assess(reaming).fabricEligible, false);

  // Cement drill-out without new formation
  const cementOnly = makeRaw({
    well_id: str('SYN-W1', 1, 0.8),
    report_date: date('2026-06-10', 1, 1.0),
    reported_drilling_hours: num(4, 1, 1.5),
    comments: { type: 'array', valueArray: [
      commentEntry({ kind: 'new_formation_drilling', comment: 'Drilled out cement and float shoe to 1200 mMD', interval: { from: 1180, to: 1200, unit: 'mMD' }, page: 1, y: 3 }),
    ] },
  });
  assert.equal(assess(cementOnly).status, 'needs_review');

  // Cement drill-out WITH documented new formation DOES qualify
  const cementPlusNew = makeRaw({
    well_id: str('SYN-W1', 1, 0.8),
    report_date: date('2026-06-10', 1, 1.0),
    reported_drilling_hours: num(10, 1, 1.5),
    comments: { type: 'array', valueArray: [
      commentEntry({ kind: 'new_formation_drilling', comment: 'Drilled out float shoe and drilled ahead new formation from 1200 mMD to 1320 mMD', interval: { from: 1200, to: 1320, unit: 'mMD' }, page: 1, y: 3 }),
    ] },
  });
  assert.equal(assess(cementPlusNew).status, 'drilling_evidence');
  assert.equal(assess(cementPlusNew).fabricEligible, true);

  // Planned target depth / next 24h plan
  const planned = makeRaw({
    well_id: str('SYN-W1', 1, 0.8),
    report_date: date('2026-06-10', 1, 1.0),
    reported_drilling_hours: num(12, 1, 1.5),
    comments: { type: 'array', valueArray: [
      commentEntry({ kind: 'new_formation_drilling', comment: 'Next 24 hrs: plan to drill 8-1/2" hole to target depth 2800 mMD', page: 1, y: 3 }),
    ] },
  });
  assert.equal(assess(planned).status, 'needs_review');

  // Conflicting / rounded zero drilling hours with performed drilling entry
  const conflictingZero = makeRaw({
    well_id: str('SYN-W1', 1, 0.8),
    report_date: date('2026-06-10', 1, 1.0),
    reported_drilling_hours: num(0, 1, 1.5),
    comments: { type: 'array', valueArray: [
      commentEntry({ kind: 'new_formation_drilling', comment: 'Drilled 8-1/2" hole from 1500 mMD to 1520 mMD', interval: { from: 1500, to: 1520, unit: 'mMD' }, page: 1, y: 3 }),
    ] },
  });
  const zeroRes = assess(conflictingZero);
  assert.equal(zeroRes.status, 'needs_review');
  assert.equal(zeroRes.fabricEligible, false);
  assert.ok(zeroRes.reasonCodes.includes('conflicting_zero_drilling_hours'));
});

test('separates publication readiness: drilling evidence with missing/ungrounded well_id or report_date is held', () => {
  const baseFields = {
    reported_drilling_hours: num(12, 1, 1.5),
    comments: { type: 'array', valueArray: [
      commentEntry({ kind: 'new_formation_drilling', comment: 'Drilled 8-1/2" hole from 1500 mMD to 1650 mMD', page: 1, y: 3 }),
    ] },
  };

  // Missing well_id
  const noWell = assess(makeRaw({ ...baseFields, report_date: date('2026-06-10', 1, 1.0) }));
  assert.equal(noWell.status, 'drilling_evidence');
  assert.equal(noWell.fabricEligible, false);
  assert.ok(noWell.reasonCodes.includes('missing_well_id'));

  // Ungrounded well_id
  const ungroundedWell = assess(makeRaw({ ...baseFields, well_id: str('SYN-W1', 1, 0.8, 0.9, ''), report_date: date('2026-06-10', 1, 1.0) }));
  assert.equal(ungroundedWell.status, 'drilling_evidence');
  assert.equal(ungroundedWell.fabricEligible, false);
  assert.ok(ungroundedWell.reasonCodes.includes('unverified_well_id'));

  // Missing report_date
  const noDate = assess(makeRaw({ ...baseFields, well_id: str('SYN-W1', 1, 0.8) }));
  assert.equal(noDate.status, 'drilling_evidence');
  assert.equal(noDate.fabricEligible, false);
  assert.ok(noDate.reasonCodes.includes('missing_report_date'));

  // Invalid calendar report_date (Feb 30)
  const badDate = assess(makeRaw({ ...baseFields, well_id: str('SYN-W1', 1, 0.8), report_date: date('2026-02-30', 1, 1.0) }));
  assert.equal(badDate.status, 'drilling_evidence');
  assert.equal(badDate.fabricEligible, false);
  assert.ok(badDate.reasonCodes.includes('unverified_report_date'));
});

test('holds on absent/invalid grounding, TVD interval basis, truncated/warned results, and legacy v4 output', () => {
  // Invalid grounding on reported_drilling_hours (page 5 > pageCount 2)
  const badPage = makeRaw({
    well_id: str('SYN-W1', 1, 0.8),
    report_date: date('2026-06-10', 1, 1.0),
    reported_drilling_hours: num(12, 5, 1.5, 0.9, 'D(5,0.5,1,3,0.4)'),
    comments: { type: 'array', valueArray: [
      commentEntry({ kind: 'new_formation_drilling', comment: 'Drilled 8-1/2" hole from 1500 mMD to 1650 mMD', page: 1, y: 3 }),
    ] },
  }, { pages: 5 });
  assert.equal(assess(badPage, 2).status, 'needs_review');
  assert.equal(assess(badPage, 2).fabricEligible, false);

  // TVD basis on new_hole_interval cannot corroborate
  const tvdOnly = makeRaw({
    well_id: str('SYN-W1', 1, 0.8),
    report_date: date('2026-06-10', 1, 1.0),
    comments: { type: 'array', valueArray: [
      commentEntry({ kind: 'new_formation_drilling', comment: 'Drilled 8-1/2" hole', interval: { from: 1500, to: 1650, unit: 'mTVD' }, page: 1, y: 3 }),
    ] },
  });
  const tvdRes = assess(tvdOnly);
  assert.equal(tvdRes.status, 'needs_review');
  assert.ok(tvdRes.reasonCodes.includes('invalid_interval_basis_or_unit'));

  // Truncated and warned results
  const validRaw = makeRaw({
    well_id: str('SYN-W1', 1, 0.8),
    report_date: date('2026-06-10', 1, 1.0),
    reported_drilling_hours: num(12, 1, 1.5),
    comments: { type: 'array', valueArray: [
      commentEntry({ kind: 'new_formation_drilling', comment: 'Drilled 8-1/2" hole from 1500 mMD to 1650 mMD', page: 1, y: 3 }),
    ] },
  });
  const validExtracted = extractTables(validRaw);
  assert.equal(assess(validRaw, 2, { ...validExtracted, truncated: true }).status, 'needs_review');
  assert.equal(assess(validRaw, 2, { ...validExtracted, warnings: true }).status, 'needs_review');
  assert.equal(assess({ ...validRaw, warnings: [{ message: 'Partial' }] }, 2).status, 'needs_review');

  // Legacy v4 schema output (no report_date / reported_drilling_hours / activity_kind) fails closed
  const legacyV4 = makeRaw({
    well_id: str('SYN-V4-01', 1, 0.8),
    rig: str('SYN-RIG', 1, 1.2),
    comments: { type: 'array', valueArray: [
      commentEntry({ comment: 'Drilled 8-1/2" hole from 1500 mMD to 1650 mMD', durationValue: 12, page: 1, y: 3 }),
    ] },
  });
  const v4Res = assess(legacyV4);
  assert.equal(v4Res.status, 'needs_review');
  assert.equal(v4Res.fabricEligible, false);
});

test('helper checks reject oilfield false positives like drilling mud/line/rig and validate MD units', () => {
  for (const nonDrilling of [
    'Drilling fluid conditioning and mud treatment',
    'Slip and cut drilling line',
    'Slip and cut rotary drilling line',
    'Pick up directional drilling BHA and RIH to shoe',
    'Directional drilling crew safety meeting',
    'Control drilling fluid weight',
    'Drilling formation integrity test (FIT)',
    'Drilling directional survey',
    'Drilling surface BOP test',
    'Drilling production casing tally',
    'Drilling open hole logs',
    'DRLG 12 hrs standby',
    'DRLG 24 hr rig move',
    'DRLG 9-5/8" shoe track',
    'Reamed drilled 8-1/2" hole from 1500 mMD to 1650 mMD',
    'Wiper trip in drilled 8-1/2" hole from 1500 ft to 1650 ft',
    'Wash and ream tight spots in drilled 8-1/2" hole from 1500 ft to 1650 ft',
    'Ream 16" drilled vertical hole from 330 ft to 1450 ft',
    'Run wireline logs in drilled open hole',
    'Condition drilled open hole',
    'Conducted BOP drill from 08:00 to 08:30',
    'Held H2S drill from 14:00 to 14:15',
    'Fire drill from 10:00 to 10:30',
    'Kick drill from 12:00 to 12:15',
    'Trip drill from 06:00 to 06:15',
    'DRILL OUT SHOE TRACK AND FLOAT SHOE, NO NEW FORMATION',
    'DRILL OUT SHOE TRACK AND RUN FIT ON NEW FORMATION',
    'Drilled from 1180 to 1200 mMD (cement plug)',
    'Drilling crew safety meeting',
    'Drilling rig move to next slot',
    'Reaming tight hole from 1000m to 1050m',
    'Drilled out float collar and cement',
    'Plan to drill 8-1/2" hole to 2500m',
    'No drilling operations today',
  ]) {
    assert.equal(describesPerformedNewHoleDrilling(nonDrilling), false, nonDrilling);
  }
  for (const drilling of [
    'Drilled 8-1/2" hole from 2100 mMD to 2250 mMD',
    'Drilled 8-1/2" hole from 2100 to 2280 mMD toward target depth 3200 mMD',
    'DRILL 16" DIR HOLE FROM 330 FT TO 1450 FT, REAM / WASH EACH STD TWICE',
    'DRILL 12 1/4" DIR HOLE FROM 2400 FT TO 3100 FT',
    'DRILL 8 1/2" DIR HOLE FROM 4500 FT TO 5100 FT',
    'CONT. TO DRILL 22" VERTICAL HOLE FROM 285 FT TO SECTION TD IN 330 FT. REAM EACH STD TWICE',
    'CONT. TO DRILL OUT SHOE TRACK, SHOE AND 10 FT NEW FORMATION',
    'CONT. TO DRILL OUT SHOE TRACK, SHOE AND 10 FT NEW FORM.',
    'DRILL 10 FT NEW FORM.',
    'CONT. TO DRILL FROM 2450 FT TO 3100 FT WITH 100% RETURNS',
    'Drill ahead 12-1/4" intermediate section',
    'DRLG 8.5 in. hole',
    'Rotary drilling formation at 25 m/hr',
    'Drilling',
  ]) {
    assert.equal(describesPerformedNewHoleDrilling(drilling), true, drilling);
  }
  assert.equal(describesRigMoveActivity('Skidded rig to slot B-04'), true);
  assert.equal(describesRigMoveActivity('RIG DOWN ON OLD LOCATION AND PREPARE RIG FOR MOVE'), true);
  assert.equal(describesRigMoveActivity('Ran 9-5/8" casing'), false);
  assert.equal(describesRigMoveActivity('Rig up cementing unit'), false);
  assert.equal(describesRigMoveActivity('Rig up wireline logging tools'), false);
  assert.equal(describesRigMoveActivity('Rig down casing crew'), false);
  assert.equal(parseMeasuredDepthUnit('mMD').valid, true);
  assert.equal(parseMeasuredDepthUnit('ftMD').valid, true);
  assert.equal(parseMeasuredDepthUnit('mTVD').valid, false);
  assert.equal(parseMeasuredDepthUnit('m / ft').valid, false);
});

test('enforces strict types, zero-footage intervals, and timed/untimed/ungrounded rig-move guards', () => {
  // Valid drilling day with directional drilling BHA prep ("other") does NOT false-hold
  const validWithBhaPrep = makeRaw({
    well_id: str('SYN-W1', 1, 0.8),
    report_date: date('2026-06-10', 1, 1.0),
    reported_drilling_hours: num(14, 1, 1.5),
    comments: { type: 'array', valueArray: [
      commentEntry({ kind: 'other', comment: 'Pick up directional drilling BHA and RIH to shoe', durationValue: 10, start: '00:00', end: '10:00', page: 1, y: 2.5 }),
      commentEntry({ kind: 'new_formation_drilling', comment: 'Drilled 8-1/2" hole from 2100 to 2280 mMD toward target depth 3200 mMD', durationValue: 14, start: '10:00', end: '24:00', page: 1, y: 3.5 }),
    ] },
  });
  assert.equal(assess(validWithBhaPrep).status, 'drilling_evidence');
  assert.equal(assess(validWithBhaPrep).fabricEligible, true);

  // Wrong field type (string instead of number) fails closed without lexicographical coercion
  const wrongTypeInterval = makeRaw({
    well_id: str('SYN-W1', 1, 0.8),
    report_date: date('2026-06-10', 1, 1.0),
    comments: { type: 'array', valueArray: [
      { type: 'object', valueObject: {
        activity_kind: str('new_formation_drilling', 1, 3),
        comment: str('Drilled 8-1/2" hole from 100 mMD to 20 mMD', 1, 3),
        new_hole_interval: { type: 'object', valueObject: { from_md: str('100', 1, 3), to_md: str('20', 1, 3), unit: str('mMD', 1, 3) } },
      } },
    ] },
  });
  const wrongTypeRes = assess(wrongTypeInterval);
  assert.equal(wrongTypeRes.status, 'needs_review');
  assert.ok(wrongTypeRes.reasonCodes.includes('invalid_field_type'));

  // Zero-footage interval (from_md === to_md) fails closed
  const zeroFootage = makeRaw({
    well_id: str('SYN-W1', 1, 0.8),
    report_date: date('2026-06-10', 1, 1.0),
    reported_drilling_hours: num(6, 1, 1.5),
    comments: { type: 'array', valueArray: [
      commentEntry({ kind: 'new_formation_drilling', comment: 'Drilled 8-1/2" hole at 1500 mMD', interval: { from: 1500, to: 1500, unit: 'mMD' }, page: 1, y: 3 }),
    ] },
  });
  assert.equal(assess(zeroFootage).status, 'needs_review');
  assert.ok(assess(zeroFootage).reasonCodes.includes('invalid_new_hole_interval'));

  // Mixed timed and untimed rig-move rows cannot qualify as rig_move_only
  const mixedTimedUntimedMove = makeRaw({
    well_id: str('SYN-W1', 1, 0.8),
    report_date: date('2026-06-10', 1, 1.0),
    reported_drilling_hours: num(0, 1, 1.5),
    reporting_period_hours: num(24, 1, 1.7),
    comments: { type: 'array', valueArray: [
      commentEntry({ kind: 'rig_move', comment: 'Tow rig to location', durationValue: 12, start: '00:00', end: '12:00', page: 1, y: 2.5 }),
      commentEntry({ kind: 'rig_move', comment: 'Rig move subtotal', durationValue: 12, page: 1, y: 3.5 }),
    ] },
  });
  assert.equal(assess(mixedTimedUntimedMove).status, 'needs_review');
  assert.ok(assess(mixedTimedUntimedMove).reasonCodes.includes('ambiguous_duration_coverage'));

  // Ungrounded timestamp on rig-move row fails closed
  const ungroundedTimeMove = makeRaw({
    well_id: str('SYN-W1', 1, 0.8),
    report_date: date('2026-06-10', 1, 1.0),
    reported_drilling_hours: num(0, 1, 1.5),
    reporting_period_hours: num(24, 1, 1.7),
    comments: { type: 'array', valueArray: [
      { type: 'object', valueObject: {
        activity_kind: str('rig_move', 1, 2.5),
        comment: str('Skid rig to slot C', 1, 2.5),
        duration_value: num(24, 1, 2.5),
        duration_unit: str('hrs', 1, 2.5),
        start_time: { type: 'time', valueTime: '00:00', confidence: 0.9 },
        end_time: { type: 'time', valueTime: '24:00', confidence: 0.9, source: 'D(1,0.5,2.5,2,0.3)' },
      } },
    ] },
  });
  assert.equal(assess(ungroundedTimeMove).status, 'needs_review');
  assert.ok(assess(ungroundedTimeMove).reasonCodes.includes('invalid_or_missing_grounding'));
});

test('koc_drill_report_v1 analyzer definition matches GA 2025-11-01 KOC-native contract', () => {
  const filePath = fileURLToPath(new URL('../analyzers/koc_drill_report_v1.json', import.meta.url));
  const def = JSON.parse(readFileSync(filePath, 'utf8'));
  assert.equal(def.baseAnalyzerId, 'prebuilt-document');
  assert.equal(def.tags?.requestedName, 'koc-drill-report-v1');
  assert.equal(def.config?.tableFormat, 'html');
  assert.equal(def.config?.estimateFieldSourceAndConfidence, true);
  assert.equal(def.config?.enableSegment, false);
  assert.equal(Object.hasOwn(def.config, 'allowInputTruncation'), false);
  const fields = def.fieldSchema?.fields ?? {};
  for (const name of ['well_id', 'report_date', 'reported_drilling_hours', 'hours_trips', 'hours_other', 'footage_24_hrs', 'depth_unit', 'installed_casings', 'bit_runs', 'operations', 'surveys', 'downtime_entries', 'bop_test_date']) {
    assert.ok(Object.hasOwn(fields, name), `missing KOC field ${name}`);
  }
  const opProps = fields.operations.items.properties;
  assert.deepEqual(Object.keys(opProps).sort(), [
    'activity_kind', 'description', 'hours', 'new_hole_from_md', 'new_hole_to_md', 'new_hole_unit', 'productive_flag',
  ]);
});

test('KOC drill-history assessment qualifies active drilling, depth_unit fallback, skips rig move, and holds casing/mismatch/competing footage', () => {
  const kocOp = ({ hours, description, kind, fromMd, toMd, unit, page = 1, y = 2, src = undefined }) => {
    const s = src !== undefined ? src : box(page, y);
    const vo = {
      hours: num(hours, page, y, 0.9, s),
      productive_flag: str('P', page, y, 0.9, s),
      description: str(description, page, y, 0.9, s),
      activity_kind: str(kind, page, y, 0.9, s),
    };
    if (fromMd !== undefined) vo.new_hole_from_md = num(fromMd, page, y + 0.2, 0.9, s);
    if (toMd !== undefined) vo.new_hole_to_md = num(toMd, page, y + 0.2, 0.9, s);
    if (unit !== undefined) vo.new_hole_unit = str(unit, page, y + 0.2, 0.9, s);
    return { type: 'object', valueObject: vo };
  };
  const assessKoc = (raw, pageCount = 2) => assessDrillHistory(raw, extractTables(raw), pageCount, { documentType: 'KOC' });

  // 1. Active KOC drilling day (24h summary matches 24h ops; interval uses depth_unit fallback)
  const active = makeRaw({
    well_id: str('SYN-BG-101', 1, 0.6),
    report_date: date('2020-01-04', 1, 0.8),
    reported_drilling_hours: num(16, 1, 1.2),
    hours_trips: num(4, 1, 1.2),
    hours_other: num(4, 1, 1.2),
    footage_24_hrs: num(320, 1, 1.4),
    depth_unit: str('ft', 1, 1.5),
    operations: { type: 'array', valueArray: [
      kocOp({ hours: 4, description: 'RIH with 8-1/2 in. BHA', kind: 'other', page: 1, y: 2.0 }),
      kocOp({ hours: 16, description: 'Cont. drilling 8-1/2 in. new formation 5020 ft to 5340 ft', kind: 'new_formation_drilling', fromMd: 5020, toMd: 5340, page: 1, y: 2.5 }),
      kocOp({ hours: 4, description: 'Circulate and survey', kind: 'other', page: 2, y: 1.5 }),
    ] },
  });
  const activeRes = assessKoc(active);
  assert.equal(activeRes.status, 'drilling_evidence');
  assert.equal(activeRes.fabricEligible, true);
  assert.ok(activeRes.reasonCodes.includes('drilling_corroborated_by_daily_hours'));
  assert.ok(activeRes.reasonCodes.includes('drilling_corroborated_by_new_hole_interval'));

  // 2. KOC rig-move-only day (HRS DRILL=0, HRS TRIPS=0, HRS OTHER=24, 24h rig move ops)
  const rigMove = makeRaw({
    well_id: str('SYN-BG-M02', 1, 0.6),
    report_date: date('2020-01-01', 1, 0.8),
    reported_drilling_hours: num(0, 1, 1.2),
    hours_trips: num(0, 1, 1.2),
    hours_other: num(24, 1, 1.2),
    footage_24_hrs: num(0, 1, 1.4),
    operations: { type: 'array', valueArray: [
      kocOp({ hours: 12, description: 'Rig down derrick and load out rig packages for rig move', kind: 'rig_move', page: 1, y: 2.0 }),
      kocOp({ hours: 12, description: 'Move rig to new location SYN-BG-M02 and rig up rig on location', kind: 'rig_move', page: 2, y: 1.5 }),
    ] },
  });
  const moveRes = assessKoc(rigMove);
  assert.equal(moveRes.status, 'rig_move_only');
  assert.equal(moveRes.fabricEligible, false);

  // 3. KOC casing / non-drilling day with retained cumulative bit_runs[] -> holds as needs_review (not rig_move_only, not drilling)
  const casingDay = makeRaw({
    well_id: str('SYN-BG-C03', 1, 0.6),
    report_date: date('2020-01-08', 1, 0.8),
    reported_drilling_hours: num(0, 1, 1.2),
    hours_trips: num(6, 1, 1.2),
    hours_other: num(18, 1, 1.2),
    footage_24_hrs: num(0, 1, 1.4),
    bit_runs: { type: 'array', valueArray: [{ type: 'object', valueObject: { cumulative_hours: num(72, 1, 1.8), cumulative_footage: num(3490, 1, 1.8) } }] },
    operations: { type: 'array', valueArray: [
      kocOp({ hours: 6, description: 'POOH with drilling BHA', kind: 'other', page: 1, y: 2.0 }),
      kocOp({ hours: 12, description: 'Run 9-5/8 in. intermediate casing', kind: 'other', page: 1, y: 2.5 }),
      kocOp({ hours: 6, description: 'Cement casing and WOC', kind: 'other', page: 2, y: 1.5 }),
    ] },
  });
  const casingRes = assessKoc(casingDay);
  assert.equal(casingRes.status, 'needs_review');
  assert.equal(casingRes.fabricEligible, false);
  assert.ok(casingRes.reasonCodes.includes('non_drilling_activity_requires_review'));

  // 4. Mismatch between computed period (24 hrs) and sum of operations[].hours (18 hrs) holds
  const mismatched = makeRaw({
    well_id: str('SYN-BG-101', 1, 0.6),
    report_date: date('2020-01-04', 1, 0.8),
    reported_drilling_hours: num(16, 1, 1.2),
    hours_trips: num(4, 1, 1.2),
    hours_other: num(4, 1, 1.2),
    operations: { type: 'array', valueArray: [
      kocOp({ hours: 18, description: 'Drilled 8-1/2 in. hole from 5020 ft to 5340 ft', kind: 'new_formation_drilling', page: 1, y: 2.0 }),
    ] },
  });
  const mismatchRes = assessKoc(mismatched);
  assert.equal(mismatchRes.status, 'needs_review');
  assert.ok(mismatchRes.reasonCodes.includes('operations_hours_mismatch'));

  // 5. Competing positive daily footage_24_hrs with HRS DRILL === 0 holds as conflicting_zero_drilling_hours
  const competingFtg = makeRaw({
    well_id: str('SYN-BG-101', 1, 0.6),
    report_date: date('2020-01-04', 1, 0.8),
    reported_drilling_hours: num(0, 1, 1.2),
    hours_trips: num(0, 1, 1.2),
    hours_other: num(24, 1, 1.2),
    footage_24_hrs: num(150, 1, 1.4),
    operations: { type: 'array', valueArray: [
      kocOp({ hours: 24, description: 'Move rig to new location', kind: 'rig_move', page: 1, y: 2.0 }),
    ] },
  });
  const ftgRes = assessKoc(competingFtg);
  assert.equal(ftgRes.status, 'needs_review');
  assert.ok(ftgRes.reasonCodes.includes('conflicting_zero_drilling_hours'));

  // 6. Negative daily footage_24_hrs holds on both drilling and rig-move days
  const negDrilling = makeRaw({
    well_id: str('SYN-BG-101', 1, 0.6),
    report_date: date('2020-01-04', 1, 0.8),
    reported_drilling_hours: num(16, 1, 1.2),
    hours_trips: num(4, 1, 1.2),
    hours_other: num(4, 1, 1.2),
    footage_24_hrs: num(-150, 1, 1.4),
    operations: { type: 'array', valueArray: [
      kocOp({ hours: 16, description: 'Drilled 8-1/2 in. hole from 5020 ft to 5340 ft', kind: 'new_formation_drilling', page: 1, y: 2.0 }),
      kocOp({ hours: 8, description: 'Circulate and survey', kind: 'other', page: 2, y: 1.5 }),
    ] },
  });
  const negDrillRes = assessKoc(negDrilling);
  assert.equal(negDrillRes.status, 'needs_review');
  assert.equal(negDrillRes.fabricEligible, false);
  assert.ok(negDrillRes.reasonCodes.includes('negative_daily_footage'));

  const negMove = makeRaw({
    well_id: str('SYN-BG-M02', 1, 0.6),
    report_date: date('2020-01-01', 1, 0.8),
    reported_drilling_hours: num(0, 1, 1.2),
    hours_trips: num(0, 1, 1.2),
    hours_other: num(24, 1, 1.2),
    footage_24_hrs: num(-50, 1, 1.4),
    operations: { type: 'array', valueArray: [
      kocOp({ hours: 24, description: 'Move rig to new location', kind: 'rig_move', page: 1, y: 2.0 }),
    ] },
  });
  assert.equal(assessKoc(negMove).status, 'needs_review');
  assert.ok(assessKoc(negMove).reasonCodes.includes('negative_daily_footage'));

  // 7. Invalid (<=0 or >48) or ungrounded operation hours cannot bypass the period-sum guard
  const invalidOpDur = makeRaw({
    well_id: str('SYN-BG-101', 1, 0.6),
    report_date: date('2020-01-04', 1, 0.8),
    reported_drilling_hours: num(16, 1, 1.2),
    hours_trips: num(4, 1, 1.2),
    hours_other: num(4, 1, 1.2),
    operations: { type: 'array', valueArray: [
      kocOp({ hours: 16, description: 'Drilled 8-1/2 in. hole from 5020 ft to 5340 ft', kind: 'new_formation_drilling', page: 1, y: 2.0 }),
      kocOp({ hours: -2, description: 'Circulate and survey', kind: 'other', page: 1, y: 2.5 }),
    ] },
  });
  assert.equal(assessKoc(invalidOpDur).status, 'needs_review');
  assert.ok(assessKoc(invalidOpDur).reasonCodes.includes('invalid_operation_hours'));

  const ungroundedOpDur = makeRaw({
    well_id: str('SYN-BG-101', 1, 0.6),
    report_date: date('2020-01-04', 1, 0.8),
    reported_drilling_hours: num(16, 1, 1.2),
    hours_trips: num(4, 1, 1.2),
    hours_other: num(4, 1, 1.2),
    operations: { type: 'array', valueArray: [
      kocOp({ hours: 16, description: 'Drilled 8-1/2 in. hole from 5020 ft to 5340 ft', kind: 'new_formation_drilling', page: 1, y: 2.0 }),
      kocOp({ hours: 2, description: 'Circulate and survey', kind: 'other', page: 1, y: 2.5, src: '' }),
    ] },
  });
  assert.equal(assessKoc(ungroundedOpDur).status, 'needs_review');
  assert.ok(assessKoc(ungroundedOpDur).reasonCodes.includes('invalid_or_missing_grounding'));

  // 8. Repeated identical descriptions with DISTINCT bounding boxes (e.g., two 12h shifts or two 0.5h rig services) are preserved
  const twoIdenticalShiftsMove = makeRaw({
    well_id: str('SYN-BG-M02', 1, 0.6),
    report_date: date('2020-01-01', 1, 0.8),
    reported_drilling_hours: num(0, 1, 1.2),
    hours_trips: num(0, 1, 1.2),
    hours_other: num(24, 1, 1.2),
    operations: { type: 'array', valueArray: [
      kocOp({ hours: 12, description: 'Rig move in progress', kind: 'rig_move', page: 1, y: 2.0 }),
      kocOp({ hours: 12, description: 'Rig move in progress', kind: 'rig_move', page: 2, y: 1.5 }),
    ] },
  });
  assert.equal(assessKoc(twoIdenticalShiftsMove).status, 'rig_move_only');

  const repeatedBoilerplateDrilling = makeRaw({
    well_id: str('SYN-BG-101', 1, 0.6),
    report_date: date('2020-01-04', 1, 0.8),
    reported_drilling_hours: num(23, 1, 1.2),
    hours_trips: num(0, 1, 1.2),
    hours_other: num(1, 1, 1.2),
    operations: { type: 'array', valueArray: [
      kocOp({ hours: 0.5, description: 'Rig service', kind: 'other', page: 1, y: 2.0 }),
      kocOp({ hours: 23, description: 'Drilled 8-1/2 in. hole from 5020 ft to 5340 ft', kind: 'new_formation_drilling', page: 1, y: 2.5 }),
      kocOp({ hours: 0.5, description: 'Rig service', kind: 'other', page: 2, y: 1.5 }),
    ] },
  });
  assert.equal(assessKoc(repeatedBoilerplateDrilling).status, 'drilling_evidence');
  assert.equal(assessKoc(repeatedBoilerplateDrilling).fabricEligible, true);
});
