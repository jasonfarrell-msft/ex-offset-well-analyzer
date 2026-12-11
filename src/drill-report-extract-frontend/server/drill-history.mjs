import { sourceRegions } from './grounding.mjs';

const POLICY_VERSION = 1;
const DURATION_TOLERANCE_HOURS = 0.05;
const MAX_EVIDENCE_ITEMS = 24;

const plannedOrFuturePattern = /\b(?:plan(?:ned|ning)?\s+to\s+drill|next\s+24\s*(?:h|hr|hrs|hour|hours)|24\s*(?:h|hr|hrs)\s*(?:forecast|plan|outlook)|proposed\s+(?:td|depth)|will\s+drill|prepare\s+to\s+(?:drill|spud)|to\s+be\s+drilled|forecast(?:\s*:\s*|\s+)drill)\b/i;
const historicalPattern = /\b(?:previous(?:ly)?\s+drilled|prior\s+well|offset\s+well|historical\s+drilling|06:00\s+depth|midnight\s+depth\s+snapshot)\b/i;
const negationPattern = /\b(?:no\s+drilling|not\s+drilling|zero\s+drilling|without\s+drilling|did\s+not\s+drill|unable\s+to\s+drill|suspended\s+drilling|no\s+new\s+(?:formation|form|fm|hole)|without\s+new\s+(?:formation|form|fm|hole))\b/i;
const passiveDrilledContextPattern = /\b(?:in|condition(?:ed|ing)?|log(?:s|ging)?\s+in|wiper\s+trip(?:\s+in)?)\s+drilled\b|\b(?:back[\s-]?ream(?:ed|ing)?|ream(?:ed|ing)?|under[\s-]?ream(?:ed|ing)?|wash(?:ed|ing)?)\b[^.,;\n]{0,40}\bdrilled\b/i;
const safetyDrillPrefixPattern = /\b(?:bop|h2s|fire|kick|trip|diverter|abandon|muster|choke|pit|well\s+control|safety|emergency|evacuation|man\s+overboard)\s+drill\b/i;
const fitOnNewFormationPattern = /\b(?:fit|lot|formation\s+integrity\s+test|leak[\s-]?off\s+test)\s+(?:on|in|of)\s+new\s+(?:formation|form|fm)\b/i;
const cementHardwarePattern = /\b(?:cement(?:\s+plug|\s+stringer)?|cmt\s+(?:plug|shoe|float|collar)|shoe\s+track|float\s+(?:collar|shoe|equipment)|bridge\s+plug|cement\s+retainer|wiper\s+plug|dv\s+tool)\b/i;
const drillOutPattern = /\b(?:drill(?:ed|ing)?|drlg)\s+out\b/i;
const newFormationExplicitPattern = /\b(?:new\s+(?:formation|form|fm)\b|new\s+hole\b|below\s+(?:casing\s+)?shoe\s+into\s+(?:new\s+)?(?:formation|form|fm)\b|drill(?:ed|ing)?\s+ahead\b|drlg\s+ahead\b|making\s+hole\b)/i;
const nonDrillingActivityQualifier = /\bdrill(?:ed|ing)?\s+(?:fluid|mud|line|crew|rig|tool|tools|bha|bit|assembly|string|pipe|collar|jar|motor|mwd|lwd|standby|meeting|safety|formation\s+integrity|integrity\s+test|fit\b|lot\b|survey|bop|casing|log(?:s|ging)?|open\s+hole\s+log(?:s|ging)?|surface\s+bop|production\s+casing|directional\s+(?:bha|tool|tools|crew|survey|kit|motor|assembly)|rotary\s+line)\b/i;
const holeTargetClause = '(?:ahead|new\\s+(?:hole|formation|form|fm)|formation|from\\s+\\d+(?!:)|to\\s+\\d+(?!:)|\\d+(?:[\\s.-]\\d+\\/\\d+|(?:\\.\\d+)?)?(?:\\s*(?:"|in\\.|in\\b|inch|mm|ft|m\\b)\\s*|\\s+)(?:new\\s+|surface\\s+|intermediate\\s+|production\\s+|pilot\\s+|vertical\\s+|dir\\.?\\s+|directional\\s+|curve\\s+|lateral\\s+|open\\s+)?(?:hole|section|formation|form|fm)|(?:surface|intermediate|production|pilot|vertical|dir\\.?|directional|curve|lateral|tangent|open)\\s+(?:hole|section))';
const explicitNewHolePattern = new RegExp(`\\b(?:drill(?:ed|ing)?\\s+${holeTargetClause}|drlg\\s+${holeTargetClause}|making\\s+hole|(?:rotary|slide|directional|control)\\s+drilled|(?:rotary|slide|directional|control)\\s+drilling\\s+${holeTargetClause}|spud(?:ded)?\\s+(?:well|and\\s+drill))\\b`, 'i');
const standaloneDrillingPattern = /^(?:cont(?:inue|inued|inuing)?\.?\s+)?(?:drill(?:ed|ing)?|drlg)(?:\s+(?:operations?|ops|ahead))?\.?$/i;
const nonRigMoveServicePattern = /\b(?:cement(?:ing)?\s+(?:unit|head|lines?|equipment)|wireline|slickline|e-line|logging\s+(?:unit|tools?)|casing\s+(?:crew|running|tong)|coiled\s+tubing|frac(?:turing)?|perforat(?:e|ing)|well\s*test(?:ing)?|bop\s+test|mud\s+logging|mwd|lwd)\b/i;
const rigMovePattern = /\b(?:rig\s*(?:move|moving)|move\s+rig|moving\s+rig|tear(?:ing)?\s+down\s+rig|prepar(?:e|ed|ing)\s+(?:rig\s+)?for\s+(?:rig\s+)?move|spot(?:ted|ting)?\s+(?:rig|carrier|derrick|substructure)|rig\s*(?:up|down)\s+(?:derrick|mast|substructure|packages?|carrier|rig|for\s+move|to\s+move|before\s+move|after\s+move|on\s+(?:old\s+|new\s+|prev(?:ious)?\s+)?location|over\s+slot|equipment\s+for\s+move)|skid(?:ded|ding)?|jack(?:ed|ing)?\s*(?:up|down)|tow(?:ed|ing)?|anchor(?:ed|ing)?\s*(?:handl|vessel|boat|tug|rig|pattern)?|position(?:ed|ing)?\s+(?:rig|over|slot)|preload(?:ed|ing)?|cantilever|mob(?:ilization|ilizing)?|demob(?:ilization|ilizing)?|transit|relocat(?:e|ed|ing)|pin(?:ned|ning)?\s+legs|pull(?:ed|ing)?\s+legs)\b/i;

function isValidCalendarDate(value) {
  if (typeof value !== 'string') return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const utc = new Date(Date.UTC(year, month - 1, day));
  return utc.getUTCFullYear() === year && utc.getUTCMonth() === month - 1 && utc.getUTCDate() === day;
}

export function parseMeasuredDepthUnit(raw) {
  if (typeof raw !== 'string') return { valid: false, reason: 'missing_unit' };
  const normalized = raw.trim().replace(/\s+/g, ' ');
  if (!normalized) return { valid: false, reason: 'missing_unit' };
  if (/\btvd\b|tvdss|true\s*vertical/i.test(normalized)) return { valid: false, reason: 'tvd_basis' };
  if (/[\/,&]|\band\b|\bor\b/i.test(normalized)) return { valid: false, reason: 'mixed_unit' };
  if (/^(?:m|meter|meters|metre|metres|m\s*md|mmd|md\s*\(m\)|m\s*\(md\))$/i.test(normalized)) {
    return { valid: true, canonical: 'm_md' };
  }
  if (/^(?:ft|foot|feet|ft\s*md|ftmd|md\s*\(ft\)|ft\s*\(md\))$/i.test(normalized)) {
    return { valid: true, canonical: 'ft_md' };
  }
  return { valid: false, reason: 'unknown_unit' };
}

function parseDurationHours(value, unit) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  if (typeof unit !== 'string') return null;
  const normalized = unit.trim().toLowerCase();
  let hours = null;
  if (/^(?:h|hr|hrs|hour|hours)$/.test(normalized)) hours = value;
  else if (/^(?:m|min|mins|minute|minutes)$/.test(normalized)) hours = value / 60;
  return hours !== null && hours > 0 && hours <= 48 ? hours : null;
}

function parseClockHours(value) {
  if (typeof value !== 'string') return null;
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = match[3] ? Number(match[3]) : 0;
  if (hours > 24 || minutes > 59 || seconds > 59) return null;
  if (hours === 24 && (minutes > 0 || seconds > 0)) return null;
  return hours + minutes / 60 + seconds / 3600;
}

export function describesPerformedNewHoleDrilling(comment) {
  if (typeof comment !== 'string') return false;
  const text = comment.slice(0, 8192).replace(/\s+/g, ' ').trim();
  if (!text) return false;
  if (negationPattern.test(text)) return false;
  if (plannedOrFuturePattern.test(text)) return false;
  if (historicalPattern.test(text)) return false;
  const cleaned = text
    .replace(new RegExp(fitOnNewFormationPattern.source, 'gi'), ' ')
    .replace(new RegExp(safetyDrillPrefixPattern.source, 'gi'), ' ')
    .replace(new RegExp(nonDrillingActivityQualifier.source, 'gi'), ' ')
    .replace(new RegExp(passiveDrilledContextPattern.source, 'gi'), ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return false;
  const hasNewFormation = newFormationExplicitPattern.test(cleaned);
  if (cementHardwarePattern.test(cleaned) && !hasNewFormation) return false;
  if (standaloneDrillingPattern.test(cleaned)) return true;
  if (drillOutPattern.test(cleaned) && hasNewFormation) return true;
  return explicitNewHolePattern.test(cleaned);
}

export function describesRigMoveActivity(comment) {
  if (typeof comment !== 'string') return false;
  const text = comment.slice(0, 8192).replace(/\s+/g, ' ').trim();
  if (!text) return false;
  if (describesPerformedNewHoleDrilling(text)) return false;
  if (nonRigMoveServicePattern.test(text)) return false;
  return rigMovePattern.test(text);
}

function addReason(reasons, code) {
  if (!reasons.includes(code)) reasons.push(code);
}

function addEvidence(evidence, fieldPath, pageNumber) {
  if (!fieldPath || !Number.isInteger(pageNumber) || evidence.length >= MAX_EVIDENCE_ITEMS) return;
  if (evidence.some(item => item.fieldPath === fieldPath && item.pageNumber === pageNumber)) return;
  evidence.push({ fieldPath, pageNumber });
}

function inspectField(rawField, fieldPath, content, rowMap, maxPage, expectedType) {
  if (!rawField || typeof rawField !== 'object' || Array.isArray(rawField)) {
    return { present: false, typeInvalid: false, value: null, grounded: false, sourceInvalid: false, pageNumber: null, fieldPath, rawSource: null };
  }
  const type = rawField.type;
  let value = null;
  let typeMatches = true;
  if (expectedType === 'string') {
    if (type !== 'string') typeMatches = false;
    else if (typeof rawField.valueString === 'string') {
      const trimmed = rawField.valueString.trim();
      value = trimmed.length ? trimmed : null;
    }
  } else if (expectedType === 'date') {
    if (type !== 'date') typeMatches = false;
    else if (typeof rawField.valueDate === 'string') {
      const trimmed = rawField.valueDate.trim();
      value = trimmed.length ? trimmed : null;
    }
  } else if (expectedType === 'time') {
    if (type !== 'time') typeMatches = false;
    else if (typeof rawField.valueTime === 'string') {
      const trimmed = rawField.valueTime.trim();
      value = trimmed.length ? trimmed : null;
    }
  } else if (expectedType === 'number') {
    if (type === 'number' && typeof rawField.valueNumber === 'number' && Number.isFinite(rawField.valueNumber)) {
      value = rawField.valueNumber;
    } else if (type === 'integer' && typeof rawField.valueInteger === 'number' && Number.isInteger(rawField.valueInteger)) {
      value = rawField.valueInteger;
    } else if (type !== 'number' && type !== 'integer') {
      typeMatches = false;
    }
  }
  const hasRawValue = rawField.valueString !== undefined || rawField.valueNumber !== undefined
    || rawField.valueInteger !== undefined || rawField.valueDate !== undefined || rawField.valueTime !== undefined;
  const typeInvalid = !typeMatches && hasRawValue;
  const present = typeMatches && value !== null;
  const row = rowMap.get(fieldPath);
  const direct = sourceRegions(rawField.source, content, { remaining: 32 });
  const rowSources = Array.isArray(row?.sources) ? row.sources : [];
  const rowValid = Boolean(row) && rowSources.length > 0 && !row.sourceIncomplete
    && rowSources.every(source => Number.isInteger(source.pageNumber) && source.pageNumber >= 1 && source.pageNumber <= maxPage);
  const directValid = direct.sources.length > 0 && !direct.sourceIncomplete
    && direct.sources.every(source => Number.isInteger(source.pageNumber) && source.pageNumber >= 1 && source.pageNumber <= maxPage);
  const grounded = present && rowValid && directValid;
  const sourceInvalid = present && !grounded;
  const pageNumber = grounded ? rowSources[0].pageNumber : null;
  return { present, typeInvalid, value, grounded, sourceInvalid, pageNumber, fieldPath, rawSource: typeof rawField.source === 'string' ? rawField.source : null };
}

export function assessDrillHistory(rawResult, extracted, pageCount, { documentType = 'PTTEP' } = {}) {
  if (documentType === 'KOC') {
    return assessKocDrillHistory(rawResult, extracted, pageCount);
  }
  const maxPage = pageCount === undefined ? 62 : pageCount;
  if (!Number.isInteger(maxPage) || maxPage < 1 || maxPage > 62) {
    return { policyVersion: POLICY_VERSION, status: 'needs_review', reasonCodes: ['invalid_page_count'], evidence: [], fabricEligible: false };
  }
  if (!rawResult || typeof rawResult !== 'object' || !Array.isArray(rawResult.contents) || rawResult.contents.length !== 1) {
    return { policyVersion: POLICY_VERSION, status: 'needs_review', reasonCodes: ['unexpected_document_count'], evidence: [], fabricEligible: false };
  }
  const content = rawResult.contents[0];
  const rows = extracted?.tables?.length === 1 && Array.isArray(extracted.tables[0]?.rows)
    ? extracted.tables[0].rows : [];
  const rowMap = new Map(rows.map(row => [row.path, row]));

  const hardHoldReasons = [];
  if (extracted?.truncated === true) addReason(hardHoldReasons, 'extraction_truncated');
  if (extracted?.warnings === true || (Array.isArray(rawResult.warnings) && rawResult.warnings.length > 0)) {
    addReason(hardHoldReasons, 'extraction_warnings');
  }
  if (extracted && Array.isArray(extracted.tables) && extracted.tables.length > 1) {
    addReason(hardHoldReasons, 'unexpected_document_count');
  }
  if (hardHoldReasons.length > 0) {
    return { policyVersion: POLICY_VERSION, status: 'needs_review', reasonCodes: hardHoldReasons, evidence: [], fabricEligible: false };
  }

  const fields = content?.fields && typeof content.fields === 'object' ? content.fields : {};

  // Independent identity and report-date validation (REQ-003).
  const wellId = inspectField(fields.well_id, 'well_id', content, rowMap, maxPage, 'string');
  const reportDate = inspectField(fields.report_date, 'report_date', content, rowMap, maxPage, 'date');
  const hasValidWellId = wellId.present && wellId.grounded;
  const hasValidReportDate = reportDate.present && reportDate.grounded && isValidCalendarDate(reportDate.value);

  // Daily summary hours.
  const drillingHours = inspectField(fields.reported_drilling_hours, 'reported_drilling_hours', content, rowMap, maxPage, 'number');
  const periodHours = inspectField(fields.reporting_period_hours, 'reporting_period_hours', content, rowMap, maxPage, 'number');

  // Penetration competing-evidence check for rig-move-only disambiguation.
  const penetrationObj = fields.penetration?.type === 'object' ? fields.penetration.valueObject : null;
  const penetrationTime = inspectField(penetrationObj?.time_value, 'penetration.time_value', content, rowMap, maxPage, 'number');
  const penetrationInterval = inspectField(penetrationObj?.interval_value, 'penetration.interval_value', content, rowMap, maxPage, 'number');
  const hasPositivePenetration = (penetrationTime.present && penetrationTime.value > 0)
    || (penetrationInterval.present && penetrationInterval.value > 0);

  const conflictReasons = [];
  const conflictEvidence = [];
  const groundingIssues = [];

  if (drillingHours.typeInvalid || periodHours.typeInvalid || penetrationTime.typeInvalid || penetrationInterval.typeInvalid) {
    addReason(conflictReasons, 'invalid_field_type');
  }
  if (drillingHours.present) {
    if (drillingHours.sourceInvalid) addReason(groundingIssues, 'invalid_or_missing_grounding');
    if (drillingHours.value < 0) {
      addReason(conflictReasons, 'invalid_drilling_hours');
      addEvidence(conflictEvidence, drillingHours.fieldPath, drillingHours.pageNumber);
    } else if (periodHours.present && periodHours.value > 0 && drillingHours.value > periodHours.value + DURATION_TOLERANCE_HOURS) {
      addReason(conflictReasons, 'drilling_hours_exceed_period');
      addEvidence(conflictEvidence, drillingHours.fieldPath, drillingHours.pageNumber);
      addEvidence(conflictEvidence, periodHours.fieldPath, periodHours.pageNumber);
    } else if (!periodHours.present && drillingHours.value > 24 + DURATION_TOLERANCE_HOURS) {
      addReason(conflictReasons, 'invalid_drilling_hours');
      addEvidence(conflictEvidence, drillingHours.fieldPath, drillingHours.pageNumber);
    }
  }
  if (periodHours.present && (periodHours.value <= 0 || periodHours.value > 48)) {
    addReason(conflictReasons, 'invalid_reporting_period');
    addEvidence(conflictEvidence, periodHours.fieldPath, periodHours.pageNumber);
  }

  // Inspect time-log activity entries.
  const rawComments = fields.comments?.type === 'array' && Array.isArray(fields.comments.valueArray)
    ? fields.comments.valueArray : [];

  const confirmedDrillingEntries = [];
  const drillingCorroboratedByInterval = [];
  const rigMoveEntries = [];
  let hasAnyDrillingSignal = false;
  let hasNonRigMoveActivity = false;
  let hasUncorroboratedDrilling = false;
  let hasInvalidIntervalBasis = false;
  let hasDecisiveGroundingFailure = false;

  for (const [index, entry] of rawComments.entries()) {
    const basePath = `comments[${index + 1}]`;
    const props = entry?.type === 'object' && entry.valueObject && typeof entry.valueObject === 'object'
      ? entry.valueObject : {};
    const kind = inspectField(props.activity_kind, `${basePath}.activity_kind`, content, rowMap, maxPage, 'string');
    const comment = inspectField(props.comment, `${basePath}.comment`, content, rowMap, maxPage, 'string');
    const durationVal = inspectField(props.duration_value, `${basePath}.duration_value`, content, rowMap, maxPage, 'number');
    const durationUnit = inspectField(props.duration_unit, `${basePath}.duration_unit`, content, rowMap, maxPage, 'string');
    const startTime = inspectField(props.start_time, `${basePath}.start_time`, content, rowMap, maxPage, 'time');
    const endTime = inspectField(props.end_time, `${basePath}.end_time`, content, rowMap, maxPage, 'time');

    const intervalObj = props.new_hole_interval?.type === 'object' && props.new_hole_interval.valueObject
      ? props.new_hole_interval.valueObject : null;
    const fromMd = inspectField(intervalObj?.from_md, `${basePath}.new_hole_interval.from_md`, content, rowMap, maxPage, 'number');
    const toMd = inspectField(intervalObj?.to_md, `${basePath}.new_hole_interval.to_md`, content, rowMap, maxPage, 'number');
    const intervalUnit = inspectField(intervalObj?.unit, `${basePath}.new_hole_interval.unit`, content, rowMap, maxPage, 'string');
    const hasIntervalData = fromMd.present || toMd.present || intervalUnit.present
      || fromMd.typeInvalid || toMd.typeInvalid || intervalUnit.typeInvalid;

    if (kind.typeInvalid || comment.typeInvalid || durationVal.typeInvalid || durationUnit.typeInvalid
        || startTime.typeInvalid || endTime.typeInvalid || fromMd.typeInvalid || toMd.typeInvalid || intervalUnit.typeInvalid) {
      addReason(conflictReasons, 'invalid_field_type');
      continue;
    }

    const textDescribesDrilling = comment.present && describesPerformedNewHoleDrilling(comment.value);

    if (kind.present && kind.value === 'new_formation_drilling') {
      hasAnyDrillingSignal = true;
      hasNonRigMoveActivity = true;

      if (kind.sourceInvalid || !comment.present || comment.sourceInvalid) {
        hasDecisiveGroundingFailure = true;
        addReason(groundingIssues, 'invalid_or_missing_grounding');
        addEvidence(conflictEvidence, comment.fieldPath, comment.pageNumber);
        addEvidence(conflictEvidence, kind.fieldPath, kind.pageNumber);
        continue;
      }

      if (!textDescribesDrilling) {
        addReason(conflictReasons, 'conflicting_activity_evidence');
        addEvidence(conflictEvidence, comment.fieldPath, comment.pageNumber);
        addEvidence(conflictEvidence, kind.fieldPath, kind.pageNumber);
        continue;
      }

      // Check tied new_hole_interval if present.
      let intervalCorroborated = false;
      if (hasIntervalData) {
        const parsedUnit = parseMeasuredDepthUnit(intervalUnit.value);
        if ((fromMd.present && fromMd.value < 0)
            || (toMd.present && toMd.value < 0)
            || (fromMd.present && toMd.present && toMd.value <= fromMd.value)) {
          addReason(conflictReasons, 'invalid_new_hole_interval');
          addEvidence(conflictEvidence, fromMd.fieldPath, fromMd.pageNumber);
          addEvidence(conflictEvidence, toMd.fieldPath, toMd.pageNumber);
          continue;
        }
        if (fromMd.sourceInvalid || toMd.sourceInvalid || intervalUnit.sourceInvalid) {
          hasDecisiveGroundingFailure = true;
          addReason(groundingIssues, 'invalid_or_missing_grounding');
        } else if (!parsedUnit.valid) {
          hasInvalidIntervalBasis = true;
        } else if (fromMd.grounded && toMd.grounded && intervalUnit.grounded && toMd.value > fromMd.value) {
          intervalCorroborated = true;
        }
      }

      const item = { basePath, kind, comment, fromMd, toMd, intervalUnit, intervalCorroborated };
      confirmedDrillingEntries.push(item);
      if (intervalCorroborated) drillingCorroboratedByInterval.push(item);
    } else {
      if (textDescribesDrilling) {
        hasAnyDrillingSignal = true;
        hasNonRigMoveActivity = true;
        if (kind.present) {
          addReason(conflictReasons, 'conflicting_activity_evidence');
          addEvidence(conflictEvidence, comment.fieldPath, comment.pageNumber);
          addEvidence(conflictEvidence, kind.fieldPath, kind.pageNumber);
        } else {
          hasUncorroboratedDrilling = true;
          addEvidence(conflictEvidence, comment.fieldPath, comment.pageNumber);
        }
      }
      if (hasIntervalData) {
        hasAnyDrillingSignal = true;
        hasNonRigMoveActivity = true;
        addReason(conflictReasons, 'conflicting_interval_on_non_drilling_entry');
        addEvidence(conflictEvidence, comment.fieldPath, comment.pageNumber);
        addEvidence(conflictEvidence, fromMd.fieldPath, fromMd.pageNumber);
        addEvidence(conflictEvidence, toMd.fieldPath, toMd.pageNumber);
      }

      if (kind.present && kind.value === 'rig_move') {
        rigMoveEntries.push({ basePath, kind, comment, durationVal, durationUnit, startTime, endTime });
      } else {
        hasNonRigMoveActivity = true;
      }
    }
  }

  // Conflict: explicit zero drilling hours alongside any drilling signal or positive penetration.
  if (drillingHours.present && drillingHours.value === 0 && (hasAnyDrillingSignal || hasPositivePenetration)) {
    addReason(conflictReasons, 'conflicting_zero_drilling_hours');
    addEvidence(conflictEvidence, drillingHours.fieldPath, drillingHours.pageNumber);
    for (const item of confirmedDrillingEntries) {
      addEvidence(conflictEvidence, item.comment.fieldPath, item.comment.pageNumber);
    }
    if (penetrationTime.grounded && penetrationTime.value > 0) {
      addEvidence(conflictEvidence, penetrationTime.fieldPath, penetrationTime.pageNumber);
    }
    if (penetrationInterval.grounded && penetrationInterval.value > 0) {
      addEvidence(conflictEvidence, penetrationInterval.fieldPath, penetrationInterval.pageNumber);
    }
  }

  // Rule 1: Hard conflicts stop automatic qualification.
  if (conflictReasons.length > 0) {
    return {
      policyVersion: POLICY_VERSION,
      status: 'needs_review',
      reasonCodes: conflictReasons,
      evidence: conflictEvidence,
      fabricEligible: false,
    };
  }

  // Rule 2: Documented drilling evidence (REQ-002 + REQ-003).
  const hasPositiveGroundedHours = drillingHours.grounded && drillingHours.value > 0;
  const hasCorroboratedDrilling = confirmedDrillingEntries.length > 0
    && (hasPositiveGroundedHours || drillingCorroboratedByInterval.length > 0);

  if (hasCorroboratedDrilling && !hasDecisiveGroundingFailure && !drillingHours.sourceInvalid) {
    const reasons = [];
    const evidence = [];
    if (hasPositiveGroundedHours) {
      addReason(reasons, 'drilling_corroborated_by_daily_hours');
      addEvidence(evidence, drillingHours.fieldPath, drillingHours.pageNumber);
    }
    if (drillingCorroboratedByInterval.length > 0) {
      addReason(reasons, 'drilling_corroborated_by_new_hole_interval');
    }
    for (const item of confirmedDrillingEntries) {
      addEvidence(evidence, item.comment.fieldPath, item.comment.pageNumber);
      if (item.intervalCorroborated) {
        addEvidence(evidence, item.fromMd.fieldPath, item.fromMd.pageNumber);
        addEvidence(evidence, item.toMd.fieldPath, item.toMd.pageNumber);
      }
    }
    if (hasValidWellId) {
      addEvidence(evidence, wellId.fieldPath, wellId.pageNumber);
    } else {
      addReason(reasons, wellId.present ? 'unverified_well_id' : 'missing_well_id');
    }
    if (hasValidReportDate) {
      addEvidence(evidence, reportDate.fieldPath, reportDate.pageNumber);
    } else {
      addReason(reasons, reportDate.present ? 'unverified_report_date' : 'missing_report_date');
    }
    return {
      policyVersion: POLICY_VERSION,
      status: 'drilling_evidence',
      reasonCodes: reasons,
      evidence,
      fabricEligible: hasValidWellId && hasValidReportDate,
    };
  }

  // If drilling was indicated but lacked valid grounding or corroboration, hold for review.
  if (hasAnyDrillingSignal || hasPositiveGroundedHours) {
    const reasons = [];
    const evidence = [];
    for (const code of groundingIssues) addReason(reasons, code);
    if (hasInvalidIntervalBasis) addReason(reasons, 'invalid_interval_basis_or_unit');
    if (confirmedDrillingEntries.length > 0 && !hasPositiveGroundedHours && drillingCorroboratedByInterval.length === 0) {
      addReason(reasons, 'uncorroborated_drilling_activity');
    }
    if (hasPositiveGroundedHours && confirmedDrillingEntries.length === 0) {
      addReason(reasons, 'missing_drilling_activity_entry');
      addEvidence(evidence, drillingHours.fieldPath, drillingHours.pageNumber);
    }
    if (hasUncorroboratedDrilling && reasons.length === 0) {
      addReason(reasons, 'unclassified_drilling_activity');
    }
    if (reasons.length === 0) addReason(reasons, 'insufficient_drilling_evidence');
    for (const item of confirmedDrillingEntries) {
      addEvidence(evidence, item.comment.fieldPath, item.comment.pageNumber);
    }
    for (const item of conflictEvidence) addEvidence(evidence, item.fieldPath, item.pageNumber);
    return {
      policyVersion: POLICY_VERSION,
      status: 'needs_review',
      reasonCodes: reasons,
      evidence,
      fabricEligible: false,
    };
  }

  // Rule 3: Confirmed rig-move-only (REQ-002).
  if (drillingHours.grounded && drillingHours.value === 0
      && periodHours.grounded && periodHours.value > 0
      && !hasNonRigMoveActivity && rigMoveEntries.length > 0 && !hasPositivePenetration) {
    const moveReasons = [];
    const moveEvidence = [];
    addEvidence(moveEvidence, drillingHours.fieldPath, drillingHours.pageNumber);
    addEvidence(moveEvidence, periodHours.fieldPath, periodHours.pageNumber);

    const seenKeys = new Set();
    const seenDurationSources = new Set();
    const timedIntervals = [];
    let hasTimedRows = false;
    let hasUntimedRows = false;
    let totalMoveHours = 0;
    let moveInvalid = false;

    for (const entry of rigMoveEntries) {
      if (entry.kind.sourceInvalid || !entry.comment.grounded || !entry.durationVal.grounded || !entry.durationUnit.grounded
          || entry.startTime.sourceInvalid || entry.endTime.sourceInvalid) {
        addReason(moveReasons, 'invalid_or_missing_grounding');
        moveInvalid = true;
        break;
      }
      if (!describesRigMoveActivity(entry.comment.value)) {
        addReason(moveReasons, 'conflicting_activity_evidence');
        addEvidence(moveEvidence, entry.comment.fieldPath, entry.comment.pageNumber);
        moveInvalid = true;
        break;
      }
      const hours = parseDurationHours(entry.durationVal.value, entry.durationUnit.value);
      if (hours === null) {
        addReason(moveReasons, 'invalid_rig_move_duration');
        moveInvalid = true;
        break;
      }

      if (entry.startTime.present !== entry.endTime.present) {
        addReason(moveReasons, 'ambiguous_duration_coverage');
        moveInvalid = true;
        break;
      }
      const startH = entry.startTime.present ? parseClockHours(entry.startTime.value) : null;
      const endH = entry.endTime.present ? parseClockHours(entry.endTime.value) : null;
      if ((entry.startTime.present && startH === null) || (entry.endTime.present && endH === null)) {
        addReason(moveReasons, 'ambiguous_duration_coverage');
        moveInvalid = true;
        break;
      }
      if (startH !== null && endH !== null) hasTimedRows = true;
      else hasUntimedRows = true;
      if (hasTimedRows && hasUntimedRows) {
        addReason(moveReasons, 'ambiguous_duration_coverage');
        moveInvalid = true;
        break;
      }

      const dedupKey = `${startH ?? ''}|${endH ?? ''}|${hours.toFixed(4)}|${entry.comment.value.toLowerCase().replace(/\s+/g, ' ')}`;
      if (seenKeys.has(dedupKey) || (entry.durationVal.rawSource && seenDurationSources.has(entry.durationVal.rawSource))) {
        continue;
      }
      seenKeys.add(dedupKey);
      if (entry.durationVal.rawSource) seenDurationSources.add(entry.durationVal.rawSource);

      if (startH !== null && endH !== null) {
        const effectiveEnd = endH === 0 && startH > 0 ? 24 : endH;
        const span = effectiveEnd - startH;
        if (span <= 0 || Math.abs(span - hours) > DURATION_TOLERANCE_HOURS) {
          addReason(moveReasons, 'ambiguous_duration_coverage');
          moveInvalid = true;
          break;
        }
        timedIntervals.push([startH, effectiveEnd]);
      }

      totalMoveHours += hours;
      addEvidence(moveEvidence, entry.comment.fieldPath, entry.comment.pageNumber);
      addEvidence(moveEvidence, entry.durationVal.fieldPath, entry.durationVal.pageNumber);
    }

    if (!moveInvalid && timedIntervals.length > 1) {
      timedIntervals.sort((a, b) => a[0] - b[0]);
      for (let i = 1; i < timedIntervals.length; i += 1) {
        if (timedIntervals[i][0] < timedIntervals[i - 1][1] - 1e-6) {
          addReason(moveReasons, 'ambiguous_duration_coverage');
          moveInvalid = true;
          break;
        }
      }
    }

    if (!moveInvalid && Math.abs(totalMoveHours - periodHours.value) <= DURATION_TOLERANCE_HOURS) {
      return {
        policyVersion: POLICY_VERSION,
        status: 'rig_move_only',
        reasonCodes: ['rig_move_only_confirmed'],
        evidence: moveEvidence,
        fabricEligible: false,
      };
    }

    if (!moveInvalid) {
      addReason(moveReasons, totalMoveHours < periodHours.value ? 'incomplete_rig_move_coverage' : 'ambiguous_duration_coverage');
    }
    return {
      policyVersion: POLICY_VERSION,
      status: 'needs_review',
      reasonCodes: moveReasons,
      evidence: moveEvidence,
      fabricEligible: false,
    };
  }

  // Rule 4: Fallback hold for review.
  const fallbackReasons = [];
  const fallbackEvidence = [];
  for (const code of groundingIssues) addReason(fallbackReasons, code);
  if (periodHours.sourceInvalid) addReason(fallbackReasons, 'invalid_or_missing_grounding');
  if (drillingHours.grounded && drillingHours.value === 0) {
    addEvidence(fallbackEvidence, drillingHours.fieldPath, drillingHours.pageNumber);
    if (!periodHours.grounded) addReason(fallbackReasons, 'missing_reporting_period_hours');
    if (hasNonRigMoveActivity) addReason(fallbackReasons, 'non_drilling_activity_requires_review');
    else if (rigMoveEntries.length === 0) addReason(fallbackReasons, 'no_activity_entries');
  } else {
    addReason(fallbackReasons, 'insufficient_drilling_evidence');
  }
  if (fallbackReasons.length === 0) addReason(fallbackReasons, 'insufficient_drilling_evidence');

  return {
    policyVersion: POLICY_VERSION,
    status: 'needs_review',
    reasonCodes: fallbackReasons,
    evidence: fallbackEvidence,
    fabricEligible: false,
  };
}

function assessKocDrillHistory(rawResult, extracted, pageCount) {
  const maxPage = pageCount === undefined ? 62 : pageCount;
  if (!Number.isInteger(maxPage) || maxPage < 1 || maxPage > 62) {
    return { policyVersion: POLICY_VERSION, status: 'needs_review', reasonCodes: ['invalid_page_count'], evidence: [], fabricEligible: false };
  }
  if (!rawResult || typeof rawResult !== 'object' || !Array.isArray(rawResult.contents) || rawResult.contents.length !== 1) {
    return { policyVersion: POLICY_VERSION, status: 'needs_review', reasonCodes: ['unexpected_document_count'], evidence: [], fabricEligible: false };
  }
  const content = rawResult.contents[0];
  const rows = extracted?.tables?.length === 1 && Array.isArray(extracted.tables[0]?.rows)
    ? extracted.tables[0].rows : [];
  const rowMap = new Map(rows.map(row => [row.path, row]));

  const hardHoldReasons = [];
  if (extracted?.truncated === true) addReason(hardHoldReasons, 'extraction_truncated');
  if (extracted?.warnings === true || (Array.isArray(rawResult.warnings) && rawResult.warnings.length > 0)) {
    addReason(hardHoldReasons, 'extraction_warnings');
  }
  if (extracted && Array.isArray(extracted.tables) && extracted.tables.length > 1) {
    addReason(hardHoldReasons, 'unexpected_document_count');
  }
  if (hardHoldReasons.length > 0) {
    return { policyVersion: POLICY_VERSION, status: 'needs_review', reasonCodes: hardHoldReasons, evidence: [], fabricEligible: false };
  }

  const fields = content?.fields && typeof content.fields === 'object' ? content.fields : {};

  // Independent identity and report-date validation (REQ-003).
  const wellId = inspectField(fields.well_id, 'well_id', content, rowMap, maxPage, 'string');
  const reportDate = inspectField(fields.report_date, 'report_date', content, rowMap, maxPage, 'date');
  const hasValidWellId = wellId.present && wellId.grounded;
  const hasValidReportDate = reportDate.present && reportDate.grounded && isValidCalendarDate(reportDate.value);

  // KOC daily hours breakdown + daily 24h footage (never cumulative bit_runs[]).
  const drillingHours = inspectField(fields.reported_drilling_hours, 'reported_drilling_hours', content, rowMap, maxPage, 'number');
  const hoursTrips = inspectField(fields.hours_trips, 'hours_trips', content, rowMap, maxPage, 'number');
  const hoursOther = inspectField(fields.hours_other, 'hours_other', content, rowMap, maxPage, 'number');
  const footage24 = inspectField(fields.footage_24_hrs, 'footage_24_hrs', content, rowMap, maxPage, 'number');
  const depthUnit = inspectField(fields.depth_unit, 'depth_unit', content, rowMap, maxPage, 'string');

  const hasPositiveDailyFootage = footage24.present && footage24.value > 0;

  const conflictReasons = [];
  const conflictEvidence = [];
  const groundingIssues = [];

  if (drillingHours.typeInvalid || hoursTrips.typeInvalid || hoursOther.typeInvalid
      || footage24.typeInvalid || depthUnit.typeInvalid) {
    addReason(conflictReasons, 'invalid_field_type');
  }
  if (footage24.present && footage24.value < 0) {
    addReason(conflictReasons, 'negative_daily_footage');
    addEvidence(conflictEvidence, footage24.fieldPath, footage24.pageNumber);
  }
  if (drillingHours.sourceInvalid) addReason(groundingIssues, 'invalid_or_missing_grounding');
  if (hoursTrips.sourceInvalid || hoursOther.sourceInvalid) addReason(groundingIssues, 'invalid_or_missing_grounding');

  if (drillingHours.present && drillingHours.value < 0) {
    addReason(conflictReasons, 'invalid_drilling_hours');
    addEvidence(conflictEvidence, drillingHours.fieldPath, drillingHours.pageNumber);
  }
  if ((hoursTrips.present && hoursTrips.value < 0) || (hoursOther.present && hoursOther.value < 0)) {
    addReason(conflictReasons, 'invalid_reporting_period');
    addEvidence(conflictEvidence, hoursTrips.fieldPath, hoursTrips.pageNumber);
    addEvidence(conflictEvidence, hoursOther.fieldPath, hoursOther.pageNumber);
  }

  // KOC reporting period is computed from grounded reported_drilling_hours + hours_trips + hours_other.
  const hasComputedPeriod = drillingHours.grounded && hoursTrips.grounded && hoursOther.grounded
    && drillingHours.value >= 0 && hoursTrips.value >= 0 && hoursOther.value >= 0;
  const computedPeriodHours = hasComputedPeriod
    ? drillingHours.value + hoursTrips.value + hoursOther.value : null;

  if (hasComputedPeriod && (computedPeriodHours <= 0 || computedPeriodHours > 48)) {
    addReason(conflictReasons, 'invalid_reporting_period');
    addEvidence(conflictEvidence, drillingHours.fieldPath, drillingHours.pageNumber);
    addEvidence(conflictEvidence, hoursTrips.fieldPath, hoursTrips.pageNumber);
    addEvidence(conflictEvidence, hoursOther.fieldPath, hoursOther.pageNumber);
  } else if (!hasComputedPeriod && drillingHours.present && drillingHours.value > 24 + DURATION_TOLERANCE_HOURS) {
    addReason(conflictReasons, 'invalid_drilling_hours');
    addEvidence(conflictEvidence, drillingHours.fieldPath, drillingHours.pageNumber);
  }

  const rawOperations = fields.operations?.type === 'array' && Array.isArray(fields.operations.valueArray)
    ? fields.operations.valueArray : [];

  const confirmedDrillingEntries = [];
  const drillingCorroboratedByInterval = [];
  const rigMoveEntries = [];
  let hasAnyDrillingSignal = false;
  let hasNonRigMoveActivity = false;
  let hasUncorroboratedDrilling = false;
  let hasInvalidIntervalBasis = false;
  let hasDecisiveGroundingFailure = false;

  let allOpsHaveGroundedHours = rawOperations.length > 0;
  let totalOpHours = 0;
  const seenOpKeys = new Set();
  const seenOpSources = new Set();

  for (const [index, entry] of rawOperations.entries()) {
    const basePath = `operations[${index + 1}]`;
    const props = entry?.type === 'object' && entry.valueObject && typeof entry.valueObject === 'object'
      ? entry.valueObject : {};
    const kind = inspectField(props.activity_kind, `${basePath}.activity_kind`, content, rowMap, maxPage, 'string');
    const description = inspectField(props.description, `${basePath}.description`, content, rowMap, maxPage, 'string');
    const opHours = inspectField(props.hours, `${basePath}.hours`, content, rowMap, maxPage, 'number');
    const fromMd = inspectField(props.new_hole_from_md, `${basePath}.new_hole_from_md`, content, rowMap, maxPage, 'number');
    const toMd = inspectField(props.new_hole_to_md, `${basePath}.new_hole_to_md`, content, rowMap, maxPage, 'number');
    const opUnit = inspectField(props.new_hole_unit, `${basePath}.new_hole_unit`, content, rowMap, maxPage, 'string');
    const hasIntervalData = fromMd.present || toMd.present || opUnit.present
      || fromMd.typeInvalid || toMd.typeInvalid || opUnit.typeInvalid;

    if (kind.typeInvalid || description.typeInvalid || opHours.typeInvalid
        || fromMd.typeInvalid || toMd.typeInvalid || opUnit.typeInvalid) {
      addReason(conflictReasons, 'invalid_field_type');
      allOpsHaveGroundedHours = false;
      continue;
    }

    if (opHours.present && (opHours.value <= 0 || opHours.value > 48)) {
      addReason(conflictReasons, 'invalid_operation_hours');
      addEvidence(conflictEvidence, opHours.fieldPath, opHours.pageNumber);
      allOpsHaveGroundedHours = false;
    } else if (opHours.sourceInvalid) {
      hasDecisiveGroundingFailure = true;
      addReason(groundingIssues, 'invalid_or_missing_grounding');
      allOpsHaveGroundedHours = false;
    } else if (opHours.grounded) {
      // KOC operations have no timestamps; distinct bounding-box sources represent distinct rows.
      const duplicateBySource = Boolean(opHours.rawSource && seenOpSources.has(opHours.rawSource));
      const opKey = `${opHours.value.toFixed(4)}|${(description.value ?? '').toLowerCase().replace(/\s+/g, ' ')}`;
      const duplicateWithoutSource = !opHours.rawSource && seenOpKeys.has(opKey);
      if (!duplicateBySource && !duplicateWithoutSource) {
        if (opHours.rawSource) seenOpSources.add(opHours.rawSource);
        else seenOpKeys.add(opKey);
        totalOpHours += opHours.value;
      }
    } else {
      allOpsHaveGroundedHours = false;
    }

    const textDescribesDrilling = description.present && describesPerformedNewHoleDrilling(description.value);

    if (kind.present && kind.value === 'new_formation_drilling') {
      hasAnyDrillingSignal = true;
      hasNonRigMoveActivity = true;

      if (kind.sourceInvalid || !description.present || description.sourceInvalid) {
        hasDecisiveGroundingFailure = true;
        addReason(groundingIssues, 'invalid_or_missing_grounding');
        addEvidence(conflictEvidence, description.fieldPath, description.pageNumber);
        addEvidence(conflictEvidence, kind.fieldPath, kind.pageNumber);
        continue;
      }

      if (!textDescribesDrilling) {
        addReason(conflictReasons, 'conflicting_activity_evidence');
        addEvidence(conflictEvidence, description.fieldPath, description.pageNumber);
        addEvidence(conflictEvidence, kind.fieldPath, kind.pageNumber);
        continue;
      }

      let intervalCorroborated = false;
      if (hasIntervalData) {
        const effectiveUnit = opUnit.present ? opUnit : depthUnit;
        const parsedUnit = parseMeasuredDepthUnit(effectiveUnit.value);
        if ((fromMd.present && fromMd.value < 0)
            || (toMd.present && toMd.value < 0)
            || (fromMd.present && toMd.present && toMd.value <= fromMd.value)) {
          addReason(conflictReasons, 'invalid_new_hole_interval');
          addEvidence(conflictEvidence, fromMd.fieldPath, fromMd.pageNumber);
          addEvidence(conflictEvidence, toMd.fieldPath, toMd.pageNumber);
          continue;
        }
        if (fromMd.sourceInvalid || toMd.sourceInvalid || effectiveUnit.sourceInvalid) {
          hasDecisiveGroundingFailure = true;
          addReason(groundingIssues, 'invalid_or_missing_grounding');
        } else if (!parsedUnit.valid) {
          hasInvalidIntervalBasis = true;
        } else if (fromMd.grounded && toMd.grounded && effectiveUnit.grounded && toMd.value > fromMd.value) {
          intervalCorroborated = true;
        }
      }

      const item = { basePath, kind, comment: description, fromMd, toMd, intervalCorroborated };
      confirmedDrillingEntries.push(item);
      if (intervalCorroborated) drillingCorroboratedByInterval.push(item);
    } else {
      if (textDescribesDrilling) {
        hasAnyDrillingSignal = true;
        hasNonRigMoveActivity = true;
        if (kind.present) {
          addReason(conflictReasons, 'conflicting_activity_evidence');
          addEvidence(conflictEvidence, description.fieldPath, description.pageNumber);
          addEvidence(conflictEvidence, kind.fieldPath, kind.pageNumber);
        } else {
          hasUncorroboratedDrilling = true;
          addEvidence(conflictEvidence, description.fieldPath, description.pageNumber);
        }
      }
      if (hasIntervalData) {
        hasAnyDrillingSignal = true;
        hasNonRigMoveActivity = true;
        addReason(conflictReasons, 'conflicting_interval_on_non_drilling_entry');
        addEvidence(conflictEvidence, description.fieldPath, description.pageNumber);
        addEvidence(conflictEvidence, fromMd.fieldPath, fromMd.pageNumber);
        addEvidence(conflictEvidence, toMd.fieldPath, toMd.pageNumber);
      }
      if (kind.present && kind.value === 'rig_move') {
        rigMoveEntries.push({ basePath, kind, comment: description, opHours });
      } else {
        hasNonRigMoveActivity = true;
      }
    }
  }

  // Flag mismatch between computed KOC period hours (HRS DRILL + HRS TRIPS + HRS OTHER) and sum of operations[].hours.
  if (hasComputedPeriod && rawOperations.length > 0) {
    if (!allOpsHaveGroundedHours) {
      hasDecisiveGroundingFailure = true;
      addReason(groundingIssues, 'invalid_or_missing_grounding');
    } else if (Math.abs(totalOpHours - computedPeriodHours) > DURATION_TOLERANCE_HOURS) {
      addReason(conflictReasons, 'operations_hours_mismatch');
      addEvidence(conflictEvidence, drillingHours.fieldPath, drillingHours.pageNumber);
      addEvidence(conflictEvidence, hoursOther.fieldPath, hoursOther.pageNumber);
    }
  }

  // Conflict: explicit zero daily drilling hours alongside any drilling signal or positive daily 24h footage.
  if (drillingHours.present && drillingHours.value === 0 && (hasAnyDrillingSignal || hasPositiveDailyFootage)) {
    addReason(conflictReasons, 'conflicting_zero_drilling_hours');
    addEvidence(conflictEvidence, drillingHours.fieldPath, drillingHours.pageNumber);
    for (const item of confirmedDrillingEntries) {
      addEvidence(conflictEvidence, item.comment.fieldPath, item.comment.pageNumber);
    }
    if (footage24.grounded && footage24.value > 0) {
      addEvidence(conflictEvidence, footage24.fieldPath, footage24.pageNumber);
    }
  }

  // Rule 1: Hard conflicts stop automatic qualification.
  if (conflictReasons.length > 0) {
    return {
      policyVersion: POLICY_VERSION,
      status: 'needs_review',
      reasonCodes: conflictReasons,
      evidence: conflictEvidence,
      fabricEligible: false,
    };
  }

  // Rule 2: Documented drilling evidence (REQ-002 + REQ-003).
  const hasPositiveGroundedHours = drillingHours.grounded && drillingHours.value > 0;
  const hasCorroboratedDrilling = confirmedDrillingEntries.length > 0
    && (hasPositiveGroundedHours || drillingCorroboratedByInterval.length > 0);

  if (hasCorroboratedDrilling && !hasDecisiveGroundingFailure && !drillingHours.sourceInvalid) {
    const reasons = [];
    const evidence = [];
    if (hasPositiveGroundedHours) {
      addReason(reasons, 'drilling_corroborated_by_daily_hours');
      addEvidence(evidence, drillingHours.fieldPath, drillingHours.pageNumber);
    }
    if (drillingCorroboratedByInterval.length > 0) {
      addReason(reasons, 'drilling_corroborated_by_new_hole_interval');
    }
    for (const item of confirmedDrillingEntries) {
      addEvidence(evidence, item.comment.fieldPath, item.comment.pageNumber);
      if (item.intervalCorroborated) {
        addEvidence(evidence, item.fromMd.fieldPath, item.fromMd.pageNumber);
        addEvidence(evidence, item.toMd.fieldPath, item.toMd.pageNumber);
      }
    }
    if (hasValidWellId) {
      addEvidence(evidence, wellId.fieldPath, wellId.pageNumber);
    } else {
      addReason(reasons, wellId.present ? 'unverified_well_id' : 'missing_well_id');
    }
    if (hasValidReportDate) {
      addEvidence(evidence, reportDate.fieldPath, reportDate.pageNumber);
    } else {
      addReason(reasons, reportDate.present ? 'unverified_report_date' : 'missing_report_date');
    }
    return {
      policyVersion: POLICY_VERSION,
      status: 'drilling_evidence',
      reasonCodes: reasons,
      evidence,
      fabricEligible: hasValidWellId && hasValidReportDate,
    };
  }

  if (hasAnyDrillingSignal || hasPositiveGroundedHours) {
    const reasons = [];
    const evidence = [];
    for (const code of groundingIssues) addReason(reasons, code);
    if (hasInvalidIntervalBasis) addReason(reasons, 'invalid_interval_basis_or_unit');
    if (confirmedDrillingEntries.length > 0 && !hasPositiveGroundedHours && drillingCorroboratedByInterval.length === 0) {
      addReason(reasons, 'uncorroborated_drilling_activity');
    }
    if (hasPositiveGroundedHours && confirmedDrillingEntries.length === 0) {
      addReason(reasons, 'missing_drilling_activity_entry');
      addEvidence(evidence, drillingHours.fieldPath, drillingHours.pageNumber);
    }
    if (hasUncorroboratedDrilling && reasons.length === 0) {
      addReason(reasons, 'unclassified_drilling_activity');
    }
    if (reasons.length === 0) addReason(reasons, 'insufficient_drilling_evidence');
    for (const item of confirmedDrillingEntries) addEvidence(evidence, item.comment.fieldPath, item.comment.pageNumber);
    for (const item of conflictEvidence) addEvidence(evidence, item.fieldPath, item.pageNumber);
    return {
      policyVersion: POLICY_VERSION,
      status: 'needs_review',
      reasonCodes: reasons,
      evidence,
      fabricEligible: false,
    };
  }

  // Rule 3: Confirmed rig-move-only (KOC-native: HRS DRILL === 0, HRS TRIPS === 0, grounded computed period > 0).
  if (drillingHours.grounded && drillingHours.value === 0
      && hasComputedPeriod && computedPeriodHours > 0 && hoursTrips.value === 0
      && !hasNonRigMoveActivity && rigMoveEntries.length > 0 && !hasPositiveDailyFootage) {
    const moveReasons = [];
    const moveEvidence = [];
    addEvidence(moveEvidence, drillingHours.fieldPath, drillingHours.pageNumber);
    addEvidence(moveEvidence, hoursOther.fieldPath, hoursOther.pageNumber);

    const seenKeys = new Set();
    const seenSources = new Set();
    let totalMoveHours = 0;
    let moveInvalid = false;

    for (const entry of rigMoveEntries) {
      if (entry.kind.sourceInvalid || !entry.comment.grounded || !entry.opHours.grounded) {
        addReason(moveReasons, 'invalid_or_missing_grounding');
        moveInvalid = true;
        break;
      }
      if (!describesRigMoveActivity(entry.comment.value)) {
        addReason(moveReasons, 'conflicting_activity_evidence');
        addEvidence(moveEvidence, entry.comment.fieldPath, entry.comment.pageNumber);
        moveInvalid = true;
        break;
      }
      const hours = entry.opHours.value;
      if (!Number.isFinite(hours) || hours <= 0 || hours > 48) {
        addReason(moveReasons, 'invalid_rig_move_duration');
        moveInvalid = true;
        break;
      }
      const duplicateBySource = Boolean(entry.opHours.rawSource && seenSources.has(entry.opHours.rawSource));
      const dedupKey = `${hours.toFixed(4)}|${entry.comment.value.toLowerCase().replace(/\s+/g, ' ')}`;
      const duplicateWithoutSource = !entry.opHours.rawSource && seenKeys.has(dedupKey);
      if (duplicateBySource || duplicateWithoutSource) {
        continue;
      }
      if (entry.opHours.rawSource) seenSources.add(entry.opHours.rawSource);
      else seenKeys.add(dedupKey);

      totalMoveHours += hours;
      addEvidence(moveEvidence, entry.comment.fieldPath, entry.comment.pageNumber);
      addEvidence(moveEvidence, entry.opHours.fieldPath, entry.opHours.pageNumber);
    }

    if (!moveInvalid && Math.abs(totalMoveHours - computedPeriodHours) <= DURATION_TOLERANCE_HOURS) {
      return {
        policyVersion: POLICY_VERSION,
        status: 'rig_move_only',
        reasonCodes: ['rig_move_only_confirmed'],
        evidence: moveEvidence,
        fabricEligible: false,
      };
    }

    if (!moveInvalid) {
      addReason(moveReasons, totalMoveHours < computedPeriodHours ? 'incomplete_rig_move_coverage' : 'ambiguous_duration_coverage');
    }
    return {
      policyVersion: POLICY_VERSION,
      status: 'needs_review',
      reasonCodes: moveReasons,
      evidence: moveEvidence,
      fabricEligible: false,
    };
  }

  // Rule 4: Fallback hold for review.
  const fallbackReasons = [];
  const fallbackEvidence = [];
  for (const code of groundingIssues) addReason(fallbackReasons, code);
  if (drillingHours.grounded && drillingHours.value === 0) {
    addEvidence(fallbackEvidence, drillingHours.fieldPath, drillingHours.pageNumber);
    if (!hasComputedPeriod) addReason(fallbackReasons, 'missing_reporting_period_hours');
    if (hasNonRigMoveActivity || (hoursTrips.present && hoursTrips.value > 0)) addReason(fallbackReasons, 'non_drilling_activity_requires_review');
    else if (rigMoveEntries.length === 0) addReason(fallbackReasons, 'no_activity_entries');
  } else {
    addReason(fallbackReasons, 'insufficient_drilling_evidence');
  }
  if (fallbackReasons.length === 0) addReason(fallbackReasons, 'insufficient_drilling_evidence');

  return {
    policyVersion: POLICY_VERSION,
    status: 'needs_review',
    reasonCodes: fallbackReasons,
    evidence: fallbackEvidence,
    fabricEligible: false,
  };
}
