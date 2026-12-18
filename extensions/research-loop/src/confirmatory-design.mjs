/**
 * Confirmatory experimental design pre-registration and post-hoc guard.
 *
 * - Freezes comparative and mechanistic protocols BEFORE formal test access.
 * - Descriptive and theoretical studies use their own applicable criteria
 *   instead of being forced into mechanistic templates.
 * - Any missing required pre-registered field (such as endToEndBudget on a
 *   comparative benchmark) prevents confirmatory classification.
 * - Any modification to frozen rules after viewing formal test results creates
 *   a new version marked `postHoc: true`, refuses retroactive freezing, and
 *   preserves exploratory results plus revision provenance.
 * - Data already used for model selection cannot serve as independent confirmation.
 * - Diagnostic only: never triggers auto-stop, compute, or model calls.
 */
import { sha256Canonical } from './canonical-json.mjs';

export const PREREG_SCHEMA = 'pi-research-loop.preregistration.v1';
export const STUDY_TYPES = Object.freeze(['comparative', 'mechanistic', 'descriptive', 'theoretical']);

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function nonEmptyArray(value) {
  return Array.isArray(value) && value.length > 0;
}

function hasBudget(value) {
  if (typeof value === 'string') return value.trim().length > 0;
  if (value && typeof value === 'object' && !Array.isArray(value)) return Object.keys(value).length > 0;
  return false;
}

function hasRuleSpec(value) {
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (value && typeof value === 'object') return Object.keys(value).length > 0;
  return false;
}

function validateRequiredFields(studyType, spec) {
  const missing = [];
  if (!STUDY_TYPES.includes(studyType)) {
    return [`invalid studyType (${studyType}); expected one of ${STUDY_TYPES.join(', ')}`];
  }
  if (!nonEmptyString(spec.claimStatement)) missing.push('claimStatement');

  if (studyType === 'descriptive') {
    if (!hasRuleSpec(spec.sampleAndSplit)) missing.push('sampleAndSplit');
    if (!hasRuleSpec(spec.measurementProtocol)) missing.push('measurementProtocol');
    if (!hasRuleSpec(spec.inclusionExclusionAndInvalidOutputRules)) missing.push('inclusionExclusionAndInvalidOutputRules');
    if (!nonEmptyString(spec.reportingScope)) missing.push('reportingScope');
    return missing;
  }

  if (studyType === 'theoretical') {
    if (!nonEmptyArray(spec.assumptions)) missing.push('assumptions');
    if (!nonEmptyArray(spec.proofObligations)) missing.push('proofObligations');
    if (!nonEmptyArray(spec.falsificationConditions)) missing.push('falsificationConditions');
    return missing;
  }

  // comparative and mechanistic share all confirmatory comparison requirements:
  if (!nonEmptyString(spec.hypothesisId)) missing.push('hypothesisId');
  if (!nonEmptyArray(spec.successCriteria)) missing.push('successCriteria');
  if (!hasRuleSpec(spec.sampleAndSplit)) missing.push('sampleAndSplit');
  if (!hasRuleSpec(spec.inclusionExclusionAndInvalidOutputRules)) missing.push('inclusionExclusionAndInvalidOutputRules');
  if (!nonEmptyArray(spec.baselines) || spec.baselines.some(b => !b || !nonEmptyString(b.name) || !nonEmptyString(b.version))) {
    missing.push('baselines(name+version)');
  }
  if (!nonEmptyString(spec.primaryMetric)) missing.push('primaryMetric');
  if (!nonEmptyString(spec.statisticalMethod)) missing.push('statisticalMethod');
  if (!Number.isInteger(spec.candidateTrials) || spec.candidateTrials < 1) missing.push('candidateTrials');
  if (!hasBudget(spec.endToEndBudget)) missing.push('endToEndBudget');
  if (!hasRuleSpec(spec.stoppingAndSelectionRules)) missing.push('stoppingAndSelectionRules');

  if (studyType === 'mechanistic') {
    if (!nonEmptyString(spec.mechanisticBasis)) missing.push('mechanisticBasis');
    if (!nonEmptyArray(spec.predictions)) missing.push('predictions');
    if (!nonEmptyArray(spec.falsificationConditions)) missing.push('falsificationConditions');
    if (!nonEmptyString(spec.strongestAlternativeExplanation)) missing.push('strongestAlternativeExplanation');
    if (!nonEmptyString(spec.discriminatingExperiment)) missing.push('discriminatingExperiment');
  }
  return missing;
}

function normalizeExpectedShardIds(value) {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const cleaned = [];
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== 'string' || !item.trim() || item.length > 120) {
      throw new Error('expectedShardIds must contain bounded non-empty strings');
    }
    const id = item.trim();
    if (seen.has(id)) throw new Error(`duplicate shard id in expectedShardIds: ${id}`);
    seen.add(id);
    cleaned.push(id);
  }
  return cleaned;
}

function normalizeSpec(input) {
  const expectedShardIds = normalizeExpectedShardIds(input.expectedShardIds);
  const experimentId = typeof input.experimentId === 'string' && input.experimentId.trim()
    ? input.experimentId.trim()
    : (expectedShardIds ? String(input.protocolId ?? '').trim() || undefined : undefined);
  const expectedReplicates = input.expectedReplicates !== undefined && Number.isInteger(Number(input.expectedReplicates)) && Number(input.expectedReplicates) >= 1
    ? Number(input.expectedReplicates)
    : undefined;
  return {
    studyType: String(input.studyType ?? 'comparative'),
    hypothesisId: typeof input.hypothesisId === 'string' ? input.hypothesisId.trim() : undefined,
    claimStatement: typeof input.claimStatement === 'string' ? input.claimStatement.trim() : undefined,
    successCriteria: Array.isArray(input.successCriteria) ? input.successCriteria : undefined,
    sampleAndSplit: input.sampleAndSplit,
    inclusionExclusionAndInvalidOutputRules: input.inclusionExclusionAndInvalidOutputRules ?? input.exclusionRules,
    baselines: Array.isArray(input.baselines) ? input.baselines : undefined,
    primaryMetric: typeof input.primaryMetric === 'string' ? input.primaryMetric.trim() : undefined,
    statisticalMethod: typeof input.statisticalMethod === 'string' ? input.statisticalMethod.trim() : undefined,
    candidateTrials: input.candidateTrials !== undefined ? Number(input.candidateTrials) : undefined,
    endToEndBudget: input.endToEndBudget,
    stoppingAndSelectionRules: input.stoppingAndSelectionRules,
    ...(experimentId ? { experimentId } : {}),
    ...(expectedShardIds ? { expectedShardIds } : {}),
    ...(expectedReplicates !== undefined ? { expectedReplicates } : {}),
    // Mechanistic extras
    mechanisticBasis: typeof input.mechanisticBasis === 'string' ? input.mechanisticBasis.trim() : undefined,
    predictions: Array.isArray(input.predictions) ? input.predictions : undefined,
    falsificationConditions: Array.isArray(input.falsificationConditions) ? input.falsificationConditions : undefined,
    strongestAlternativeExplanation: typeof input.strongestAlternativeExplanation === 'string' ? input.strongestAlternativeExplanation.trim() : undefined,
    discriminatingExperiment: typeof input.discriminatingExperiment === 'string' ? input.discriminatingExperiment.trim() : undefined,
    // Descriptive extras
    measurementProtocol: input.measurementProtocol,
    reportingScope: typeof input.reportingScope === 'string' ? input.reportingScope.trim() : undefined,
    // Theoretical extras
    assumptions: Array.isArray(input.assumptions) ? input.assumptions : undefined,
    proofObligations: Array.isArray(input.proofObligations) ? input.proofObligations : undefined,
  };
}

/**
 * Freeze or revise a study protocol in state.protocols.
 * Revisions after viewing formal test results never retroactively freeze the
 * original protocol and are explicitly tagged postHoc with revision provenance.
 */
export function registerStudyProtocol(state, input, options = {}) {
  const protocolId = typeof input?.protocolId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(input.protocolId)
    ? input.protocolId
    : null;
  if (!protocolId) throw new Error('protocolId must be a valid identifier');

  const nowIso = (options.now ? new Date(options.now()) : new Date()).toISOString();
  const spec = normalizeSpec(input);
  const missingFields = validateRequiredFields(spec.studyType, spec);

  state.protocols = Array.isArray(state.protocols) ? state.protocols : [];
  const existingIdx = state.protocols.findIndex(p => p.protocolId === protocolId);
  const previous = existingIdx >= 0 ? state.protocols[existingIdx] : null;

  const viewedBeforeThis = Boolean(
    input.afterViewingResults === true
    || input.resultsViewedAt
    || previous?.formalTestAccessedAt,
  );

  const version = (previous?.version ?? 0) + 1;
  const protocolDigest = sha256Canonical({ protocolId, version, spec });

  // Can only be frozen as confirmatory if complete AND never touched formal results beforehand!
  const canFreeze = missingFields.length === 0 && !viewedBeforeThis;
  const retroactiveFreezeRefused = viewedBeforeThis && (input.freeze === true || Boolean(previous?.frozen));
  const revisionSource = typeof input.revisionSource === 'string' && input.revisionSource.trim()
    ? input.revisionSource.trim()
    : viewedBeforeThis
      ? 'modified_after_viewing_results'
      : previous
        ? 'pre_test_protocol_update'
        : 'initial_registration';

  const history = Array.isArray(previous?.history) ? [...previous.history] : [];
  if (previous) {
    const { history: _h, ...prevSnap } = previous;
    history.push(prevSnap);
  }

  const shardManifest = spec.experimentId && Array.isArray(spec.expectedShardIds) && spec.expectedShardIds.length > 0
    ? {
        experimentId: spec.experimentId,
        protocolId,
        protocolVersion: version,
        expectedShardIds: [...spec.expectedShardIds],
        expectedReplicates: spec.expectedReplicates ?? null,
        frozen: canFreeze,
        frozenAt: canFreeze ? nowIso : null,
        manifestDigest: sha256Canonical({
          experimentId: spec.experimentId,
          expectedShardIds: spec.expectedShardIds,
          expectedReplicates: spec.expectedReplicates ?? null,
        }),
      }
    : null;

  const record = {
    schema: PREREG_SCHEMA,
    protocolId,
    version,
    parentVersion: previous?.version ?? null,
    studyType: spec.studyType,
    spec,
    ...(shardManifest ? { shardManifest } : {}),
    protocolDigest,
    missingFields,
    frozen: canFreeze,
    frozenAt: canFreeze ? nowIso : null,
    confirmatoryEligible: canFreeze,
    classification: canFreeze ? 'confirmatory_preregistered' : 'exploratory',
    postHoc: viewedBeforeThis || input.postHoc === true,
    revisedAfterResults: viewedBeforeThis,
    retroactiveFreezeRefused,
    revisionSource,
    formalTestAccessedAt: previous?.formalTestAccessedAt ?? (input.resultsViewedAt ? new Date(input.resultsViewedAt).toISOString() : null),
    splitsUsedForSelection: Array.isArray(previous?.splitsUsedForSelection) ? [...previous.splitsUsedForSelection] : [],
    recordedAt: nowIso,
    history,
  };

  if (existingIdx >= 0) state.protocols[existingIdx] = record;
  else state.protocols.push(record);

  // Freeze experiment shard manifest in state.experimentManifests (immutable once frozen).
  if (shardManifest && canFreeze) {
    state.experimentManifests = state.experimentManifests && typeof state.experimentManifests === 'object' && !Array.isArray(state.experimentManifests)
      ? state.experimentManifests
      : {};
    const prevManifest = state.experimentManifests[shardManifest.experimentId];
    if (prevManifest && prevManifest.frozen === true && prevManifest.manifestDigest !== shardManifest.manifestDigest) {
      throw new Error(`frozen experiment manifest "${shardManifest.experimentId}" cannot be overwritten`);
    }
    state.experimentManifests[shardManifest.experimentId] = shardManifest;
  }
  return record;
}

export function recordFormalTestAccess(state, { protocolId, splitId, usedForSelection = false }, options = {}) {
  const protocol = (state.protocols ?? []).find(p => p.protocolId === protocolId);
  if (!protocol) throw new Error(`unknown protocolId: ${protocolId}`);
  const nowIso = (options.now ? new Date(options.now()) : new Date()).toISOString();
  if (!protocol.formalTestAccessedAt) {
    protocol.formalTestAccessedAt = nowIso;
  }
  if (usedForSelection && typeof splitId === 'string' && splitId.trim()) {
    protocol.splitsUsedForSelection = [...new Set([...(protocol.splitsUsedForSelection ?? []), splitId.trim()])];
  }
  return protocol;
}

/**
 * Deterministically evaluate whether an experimental result qualifies as
 * confirmatory evidence under a frozen pre-registered protocol.
 */
export function evaluateConfirmatoryResult(state, input = {}) {
  const protocolId = input.protocolId;
  const protocol = (state?.protocols ?? []).find(p => p.protocolId === protocolId);
  if (!protocol) {
    return {
      confirmatory: false,
      classification: 'exploratory',
      reasons: [`protocol "${protocolId ?? ''}" is not registered`],
      missingFields: [],
      postHocExplanation: input.postHocExplanation === true,
      exploratoryResultPreserved: true,
      retroactiveFreezeAllowed: false,
      autoActionsTriggered: false,
    };
  }

  // Locate target version (original frozen version if requested, else current)
  let target = protocol;
  if (Number.isInteger(input.protocolVersion) && input.protocolVersion !== protocol.version) {
    const found = (protocol.history ?? []).find(h => h.version === input.protocolVersion);
    if (found) target = found;
  }

  const reasons = [];
  if (target.missingFields?.length) {
    reasons.push(`protocol missing required pre-registration fields: ${target.missingFields.join(', ')}`);
  }
  if (!target.frozen || target.confirmatoryEligible !== true) {
    reasons.push('protocol is not frozen as a confirmatory pre-registration');
  }
  if (target.revisedAfterResults || target.postHoc) {
    reasons.push(`protocol version ${target.version} was revised after viewing results (${target.revisionSource}); cannot count as confirmatory under original plan`);
  }
  if (input.primaryMetricUsed && target.spec?.primaryMetric && input.primaryMetricUsed !== target.spec.primaryMetric) {
    reasons.push(`primaryMetric changed from frozen "${target.spec.primaryMetric}" to "${input.primaryMetricUsed}" after results`);
  }
  if (input.exclusionRulesUsed !== undefined && target.spec?.inclusionExclusionAndInvalidOutputRules !== undefined) {
    if (sha256Canonical(input.exclusionRulesUsed) !== sha256Canonical(target.spec.inclusionExclusionAndInvalidOutputRules)) {
      reasons.push('inclusion/exclusion rules differ from frozen pre-registration');
    }
  }
  if (input.usedForSelection === true) {
    reasons.push('data used for model/variant selection cannot serve as independent confirmatory evidence');
  }
  if (typeof input.splitId === 'string' && (protocol.splitsUsedForSelection ?? []).includes(input.splitId)) {
    reasons.push(`split "${input.splitId}" was already used for selection and cannot be reused for independent confirmation`);
  }
  if (Number.isInteger(input.totalShards) && Number.isInteger(input.verifiedReceipts) && input.verifiedReceipts < input.totalShards) {
    reasons.push(`multi-shard verification incomplete (${input.verifiedReceipts}/${input.totalShards} receipts verified)`);
  }

  const confirmatory = reasons.length === 0;
  return {
    confirmatory,
    classification: confirmatory ? 'confirmatory' : 'exploratory',
    protocolId: protocol.protocolId,
    protocolVersion: target.version,
    protocolDigest: target.protocolDigest,
    studyType: target.studyType,
    reasons,
    missingFields: target.missingFields ?? [],
    revisionProvenance: {
      version: target.version,
      parentVersion: target.parentVersion ?? null,
      revisionSource: target.revisionSource,
      revisedAfterResults: target.revisedAfterResults === true,
      retroactiveFreezeRefused: target.retroactiveFreezeRefused === true,
    },
    postHocExplanation: input.postHocExplanation === true || target.postHoc === true,
    ...(input.postHocExplanation === true || target.postHoc === true ? { explanationLabel: '事后提出' } : {}),
    exploratoryResultPreserved: true,
    retroactiveFreezeAllowed: false,
    autoActionsTriggered: false,
  };
}
