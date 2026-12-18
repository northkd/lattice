/**
 * Deterministic, read-only scientific progress analyzer.
 *
 * Keeps execution/engineering health separate from scientific progress:
 * - Groups outcomes strictly by (hypothesisId, methodVersion, evalProtocol, split)
 *   so different hypotheses and dev/exploratory vs formal confirmatory splits never mix.
 * - Aggregates multi-shard jobs into one method-level judgment while retaining
 *   per-shard execution and receipt verification status.
 * - Counts scientific progress only when traceable evidence updates a judgment or
 *   eliminates a route (reliable negative / counterexample counts as progress;
 *   positive engineering/debug fixes do NOT reset scientific stagnation).
 * - Distinguishes resource_wait, missing_receipt, true_negative, and unknown
 *   without guessing from bare `signal`.
 * - Diagnostic only: never triggers auto-stop, topic switch, extra compute, or model calls.
 */

export const OUTCOME_CATEGORIES = Object.freeze([
  'evidence_progress',
  'true_negative',
  'counterexample_verified',
  'resource_wait',
  'missing_receipt',
  'engineering_fix',
  'unknown',
]);

export const EVAL_SPLITS = Object.freeze([
  'dev',
  'validation',
  'test',
  'confirmatory',
  'exploratory',
]);

const ENGINEERING_KINDS = new Set(['debug', 'implementation']);

function hasTraceableEvidence(attempt) {
  return (Array.isArray(attempt?.evidence) && attempt.evidence.length > 0)
    || Boolean(attempt?.evidenceManifestDigest);
}

function isShardAttempt(attempt) {
  return Boolean(attempt?.experimentId || attempt?.shardGroupId || attempt?.shardId);
}

function shardGroupKeyFor(attempt) {
  if (typeof attempt?.experimentId === 'string' && attempt.experimentId.trim()) {
    const expId = attempt.experimentId.trim();
    const repId = typeof attempt.replicateId === 'string' && attempt.replicateId.trim()
      ? attempt.replicateId.trim()
      : 'unspecified';
    return `exp:${expId}::rep:${repId}`;
  }
  if (typeof attempt?.shardGroupId === 'string' && attempt.shardGroupId.trim()) {
    const gid = attempt.shardGroupId.trim();
    if (typeof attempt.replicateId === 'string' && attempt.replicateId.trim()) {
      return `legacy:${gid}::rep:${attempt.replicateId.trim()}`;
    }
    return `legacy:${gid}`;
  }
  return null;
}

function classifyOutcome(attempt) {
  if (typeof attempt?.outcomeCategory === 'string' && OUTCOME_CATEGORIES.includes(attempt.outcomeCategory)) {
    return attempt.outcomeCategory;
  }
  if (isShardAttempt(attempt) && attempt?.receiptVerified === false) {
    return 'missing_receipt';
  }
  if (ENGINEERING_KINDS.has(attempt?.kind)) {
    return 'engineering_fix';
  }
  if (attempt?.judgmentChange && hasTraceableEvidence(attempt)) {
    return attempt.judgmentChange.routeEliminated === true ? 'counterexample_verified' : 'evidence_progress';
  }
  // Never guess resource_wait vs missing_receipt vs true_negative from bare `signal`.
  return 'unknown';
}

function isScientificProgressAttempt(attempt, category) {
  if (!hasTraceableEvidence(attempt)) return false;
  if (category === 'counterexample_verified') return true;
  if (category === 'evidence_progress') return true;
  if (attempt?.judgmentChange && typeof attempt.judgmentChange === 'object' && attempt.judgmentChange.to !== attempt.judgmentChange.from) {
    return true;
  }
  // Positive engineering/debug fixes never reset scientific stagnation.
  if (ENGINEERING_KINDS.has(attempt?.kind)) return false;
  if (isShardAttempt(attempt) && attempt?.receiptVerified === false) return false;
  if (['experiment', 'analysis', 'derivation', 'milestone'].includes(attempt?.kind) && attempt?.signal === 'positive') {
    return true;
  }
  return false;
}

function collectFrozenExperimentManifests(state) {
  const manifests = new Map();
  const add = (m) => {
    if (!m || typeof m !== 'object' || m.frozen !== true) return;
    if (typeof m.experimentId !== 'string' || !m.experimentId.trim()) return;
    if (!Array.isArray(m.expectedShardIds) || m.expectedShardIds.length === 0) return;
    const ids = m.expectedShardIds.filter(id => typeof id === 'string' && id.trim()).map(id => id.trim());
    if (ids.length === 0) return;
    if (!manifests.has(m.experimentId.trim())) {
      manifests.set(m.experimentId.trim(), {
        experimentId: m.experimentId.trim(),
        expectedShardIds: [...new Set(ids)],
        expectedReplicates: Number.isInteger(m.expectedReplicates) && m.expectedReplicates >= 1 ? m.expectedReplicates : null,
        manifestDigest: m.manifestDigest ?? null,
        frozen: true,
      });
    }
  };
  if (state?.experimentManifests && typeof state.experimentManifests === 'object' && !Array.isArray(state.experimentManifests)) {
    for (const m of Object.values(state.experimentManifests)) add(m);
  }
  if (Array.isArray(state?.protocols)) {
    for (const p of state.protocols) {
      if (p?.frozen === true && p.shardManifest) add(p.shardManifest);
      for (const h of p?.history ?? []) {
        if (h?.frozen === true && h.shardManifest) add(h.shardManifest);
      }
    }
  }
  return manifests;
}

function sameVerifiedShardOutcome(a, b) {
  return a.signal === b.signal
    && a.exitedCleanly === b.exitedCleanly
    && a.receiptVerified === b.receiptVerified
    && a.evidenceManifestDigest === b.evidenceManifestDigest
    && JSON.stringify(a.evidence ?? []) === JSON.stringify(b.evidence ?? []);
}

function shardSummary(records, state) {
  const frozenManifests = collectFrozenExperimentManifests(state);
  const byGroup = new Map();

  for (const r of records) {
    const key = shardGroupKeyFor(r);
    if (!key) continue;
    const experimentId = typeof r.experimentId === 'string' && r.experimentId.trim() ? r.experimentId.trim() : null;
    const replicateId = typeof r.replicateId === 'string' && r.replicateId.trim() ? r.replicateId.trim() : null;
    const legacyGroupId = typeof r.shardGroupId === 'string' && r.shardGroupId.trim() ? r.shardGroupId.trim() : null;

    if (!byGroup.has(key)) {
      byGroup.set(key, {
        groupKey: key,
        experimentId,
        replicateId,
        shardGroupId: legacyGroupId ?? (experimentId ? (replicateId ? `${experimentId}:${replicateId}` : experimentId) : key),
        isLegacyFormat: !experimentId,
        hypothesisId: r.hypothesisId ?? 'unspecified',
        methodVersion: r.methodVersion ?? 'unspecified',
        evalProtocol: r.evalProtocol ?? 'unspecified',
        split: r.split ?? 'unspecified',
        declaredTotal: Number.isInteger(r.totalShards) && r.totalShards > 0 ? r.totalShards : null,
        shards: new Map(),
        conflicts: [],
        metadataConflicts: [],
      });
    }
    const group = byGroup.get(key);
    if (Number.isInteger(r.totalShards) && r.totalShards > 0) {
      group.declaredTotal = Math.max(group.declaredTotal ?? 0, r.totalShards);
    }
    // Detect inconsistent protocol/split metadata within the same (experimentId, replicateId) group.
    if (experimentId) {
      const nextProto = r.evalProtocol ?? 'unspecified';
      const nextSplit = r.split ?? 'unspecified';
      const nextMethod = r.methodVersion ?? 'unspecified';
      if (nextProto !== group.evalProtocol || nextSplit !== group.split || nextMethod !== group.methodVersion) {
        group.metadataConflicts.push({
          seq: r.seq,
          expected: { evalProtocol: group.evalProtocol, split: group.split, methodVersion: group.methodVersion },
          observed: { evalProtocol: nextProto, split: nextSplit, methodVersion: nextMethod },
        });
      }
    }

    const shardId = (typeof r.shardId === 'string' && r.shardId.trim())
      ? r.shardId.trim()
      : (typeof r.shardRef === 'string' && r.shardRef.trim()
          ? r.shardRef.trim()
          : (Number.isInteger(r.shardIndex) ? `shard-${r.shardIndex}` : `seq-${r.seq}`));

    const attemptEntry = {
      shardId,
      seq: r.seq,
      shardRunId: r.shardRunId ?? null,
      isRetry: r.isRetry === true,
      retryOf: r.retryOf ?? null,
      exitedCleanly: r.shardExitedCleanly !== undefined ? Boolean(r.shardExitedCleanly) : r.signal !== 'error' && r.signal !== 'blocked',
      receiptVerified: r.receiptVerified === true,
      signal: r.signal,
      evidence: Array.isArray(r.evidence) ? [...r.evidence] : [],
      evidenceManifestDigest: r.evidenceManifestDigest ?? null,
    };

    const existingSlot = group.shards.get(shardId);
    if (!existingSlot) {
      group.shards.set(shardId, {
        shardId,
        attempts: [attemptEntry],
        retryCount: attemptEntry.isRetry ? 1 : 0,
        conflict: false,
        conflictReasons: [],
        effective: attemptEntry,
      });
    } else {
      const priorAttempts = existingSlot.attempts;
      const priorVerified = priorAttempts.filter(a => a.receiptVerified === true && a.exitedCleanly === true);
      existingSlot.attempts.push(attemptEntry);

      if (priorVerified.length > 0) {
        // NEVER silently overwrite a previously verified shard result!
        const firstVerified = priorVerified[0];
        const distinctRun = Boolean(attemptEntry.shardRunId && firstVerified.shardRunId && attemptEntry.shardRunId !== firstVerified.shardRunId);
        const differs = !sameVerifiedShardOutcome(firstVerified, attemptEntry) || distinctRun || attemptEntry.isRetry === true;
        if (differs) {
          existingSlot.conflict = true;
          existingSlot.conflictReasons.push('conflicting_duplicate_or_overwrite_of_verified_shard');
          group.conflicts.push({
            shardId,
            reason: 'conflicting_duplicate_or_overwrite_of_verified_shard',
            attempts: existingSlot.attempts.map(a => ({
              seq: a.seq,
              shardRunId: a.shardRunId,
              signal: a.signal,
              exitedCleanly: a.exitedCleanly,
              receiptVerified: a.receiptVerified,
              isRetry: a.isRetry,
            })),
          });
        }
      } else {
        // Prior attempt(s) were failed or unverified -> valid retry preserves full attempt history.
        const isExplicitRetry = attemptEntry.isRetry === true || Boolean(attemptEntry.retryOf);
        const priorFailedOrUnverified = priorAttempts.every(a => !a.receiptVerified || !a.exitedCleanly);
        if (isExplicitRetry || priorFailedOrUnverified) {
          existingSlot.retryCount += 1;
          existingSlot.effective = attemptEntry;
        } else {
          existingSlot.conflict = true;
          existingSlot.conflictReasons.push('unexplained_duplicate_shard_attempt');
          group.conflicts.push({ shardId, reason: 'unexplained_duplicate_shard_attempt' });
        }
      }
    }
  }

  const aggregated = [];
  for (const group of byGroup.values()) {
    const frozenManifest = group.experimentId ? (frozenManifests.get(group.experimentId) ?? null) : null;
    const manifestFrozen = Boolean(frozenManifest && frozenManifest.frozen === true && frozenManifest.expectedShardIds.length > 0);
    const expectedShardIds = manifestFrozen ? [...frozenManifest.expectedShardIds] : null;
    const unexpectedShards = expectedShardIds
      ? [...group.shards.keys()].filter(id => !expectedShardIds.includes(id))
      : [];
    for (const badId of unexpectedShards) {
      group.conflicts.push({ shardId: badId, reason: 'shard_not_in_frozen_manifest' });
    }

    const orderedShardIds = expectedShardIds
      ? [...expectedShardIds.filter(id => group.shards.has(id)), ...unexpectedShards]
      : [...group.shards.keys()];

    const list = orderedShardIds.map(id => {
      const slot = group.shards.get(id);
      return {
        shardId: slot.shardId,
        seq: slot.effective.seq,
        shardRunId: slot.effective.shardRunId,
        exitedCleanly: slot.effective.exitedCleanly,
        receiptVerified: slot.effective.receiptVerified,
        signal: slot.effective.signal,
        evidence: slot.effective.evidence,
        retryCount: slot.retryCount,
        attemptCount: slot.attempts.length,
        conflict: slot.conflict,
        ...(slot.conflictReasons.length ? { conflictReasons: [...slot.conflictReasons] } : {}),
        attempts: slot.attempts,
      };
    });

    const total = expectedShardIds ? expectedShardIds.length : (group.declaredTotal ?? list.length);
    const missingShards = expectedShardIds
      ? expectedShardIds.filter(id => !group.shards.has(id))
      : [];
    const expectedEntries = expectedShardIds
      ? expectedShardIds.map(id => group.shards.get(id)).filter(Boolean)
      : [...group.shards.values()];
    const exitedCleanlyCount = expectedEntries.filter(slot => slot.effective.exitedCleanly).length;
    const verifiedReceiptCount = expectedEntries.filter(slot => slot.effective.receiptVerified && slot.effective.exitedCleanly && !slot.conflict).length;
    const unverifiedShards = expectedEntries
      .filter(slot => !slot.effective.receiptVerified || !slot.effective.exitedCleanly)
      .map(slot => slot.shardId);
    const totalRetries = list.reduce((sum, s) => sum + s.retryCount, 0);
    const hasConflicts = group.conflicts.length > 0 || group.metadataConflicts.length > 0 || unexpectedShards.length > 0 || list.some(s => s.conflict);
    const missingCount = expectedShardIds
      ? (missingShards.length + unverifiedShards.length)
      : Math.max(0, total - verifiedReceiptCount);

    let methodJudgment = 'unknown';
    let complete = false;
    let confirmatoryUsable = false;
    let nextStep = null;

    if (hasConflicts) {
      methodJudgment = 'conflict';
      complete = false;
      confirmatoryUsable = false;
      nextStep = `检测到分片冲突或超清单分片（${group.conflicts.map(c => c.shardId).join(', ') || 'metadata'}），已保留全部尝试记录；核清前禁止覆盖或用于确认性比较。`;
    } else if (missingCount > 0 || exitedCleanlyCount < total) {
      methodJudgment = 'pending_verification';
      complete = false;
      confirmatoryUsable = false;
      const pendingIds = [...new Set([...unverifiedShards, ...missingShards])];
      nextStep = pendingIds.length
        ? `只查原编号的 ${pendingIds.length} 份回执（${pendingIds.join(', ')}）；禁止重投。`
        : `仅 ${verifiedReceiptCount}/${total} 份回执可核，查清缺失回执；禁止重投。`;
    } else if (!manifestFrozen) {
      // Missing frozen shard manifest can NEVER falsely report complete or confirmatoryUsable!
      methodJudgment = 'missing_frozen_manifest';
      complete = false;
      confirmatoryUsable = false;
      nextStep = '缺少冻结实验分片清单（experimentId + expectedShardIds），不能判定完整或用于确认性比较；请先核对冻结实验清单。';
    } else if (expectedEntries.some(slot => slot.effective.signal === 'negative')) {
      methodJudgment = 'negative_or_mixed';
      complete = true;
      confirmatoryUsable = true;
    } else if (expectedEntries.every(slot => slot.effective.signal === 'positive')) {
      methodJudgment = 'positive_merged';
      complete = true;
      confirmatoryUsable = true;
    } else {
      methodJudgment = 'inconclusive';
      complete = true;
      confirmatoryUsable = true;
    }

    aggregated.push({
      groupKey: group.groupKey,
      experimentId: group.experimentId,
      replicateId: group.replicateId,
      shardGroupId: group.shardGroupId,
      manifestFrozen,
      legacyDisplay: !manifestFrozen && group.isLegacyFormat,
      complete,
      hypothesisId: group.hypothesisId,
      methodVersion: group.methodVersion,
      evalProtocol: group.evalProtocol,
      split: group.split,
      expectedShardIds,
      expectedReplicates: frozenManifest?.expectedReplicates ?? null,
      totalShards: total,
      recordedShards: list.length,
      exitedCleanlyCount,
      verifiedReceiptCount,
      unverifiedShards,
      missingShards,
      unexpectedShards,
      retryCount: totalRetries,
      hasConflicts,
      conflicts: group.conflicts,
      metadataConflicts: group.metadataConflicts,
      methodJudgment,
      confirmatoryUsable,
      nextStep,
      shards: list,
    });
  }
  return aggregated;
}

export function analyzeScientificProgress(phaseLedger, state, { staleAfter = 3 } = {}) {
  const groups = new Map();
  const outcomeCounts = {
    evidence_progress: 0,
    true_negative: 0,
    counterexample_verified: 0,
    resource_wait: 0,
    missing_receipt: 0,
    engineering_fix: 0,
    unknown: 0,
  };
  const eliminatedRoutes = [];
  const postHocExplanations = [];

  let scientificAttempts = 0;
  let engineeringAttempts = 0;
  let sinceScientificProgress = 0;
  let validProgressEvents = 0;
  let validNegativeProgressEvents = 0;
  let lastProgressSeq = null;
  const seenShardGroupsForStall = new Set();

  for (const attempt of phaseLedger) {
    const category = classifyOutcome(attempt);
    outcomeCounts[category] += 1;

    if (attempt.postHocExplanation === true) {
      postHocExplanations.push({ seq: attempt.seq, hypothesisId: attempt.hypothesisId ?? null, action: attempt.action, label: '事后提出' });
    }

    const isEng = ENGINEERING_KINDS.has(attempt.kind) && category === 'engineering_fix';
    if (isEng) {
      engineeringAttempts += 1;
      // Engineering/debug attempts improve execution health, NEVER reset scientific stagnation!
      continue;
    }

    // Group strictly by hypothesisId + methodVersion + evalProtocol + split (never mix dev and confirmatory).
    const hId = attempt.hypothesisId ?? 'unspecified';
    const mVer = attempt.methodVersion ?? 'unspecified';
    const proto = attempt.evalProtocol ?? 'unspecified';
    const split = attempt.split ?? 'unspecified';
    const groupKey = `${hId}::${mVer}::${proto}::${split}`;
    if (!groups.has(groupKey)) {
      groups.set(groupKey, {
        hypothesisId: hId,
        methodVersion: mVer,
        evalProtocol: proto,
        split,
        attempts: 0,
        evidenceBackedAttempts: 0,
        outcomes: [],
        judgmentChanges: [],
        latestStatus: 'unknown',
      });
    }
    const g = groups.get(groupKey);
    g.attempts += 1;
    if (hasTraceableEvidence(attempt)) g.evidenceBackedAttempts += 1;
    g.outcomes.push({ seq: attempt.seq, kind: attempt.kind, signal: attempt.signal, category, receiptVerified: attempt.receiptVerified });
    if (attempt.judgmentChange) {
      g.judgmentChanges.push({ seq: attempt.seq, ...attempt.judgmentChange });
      g.latestStatus = attempt.judgmentChange.to ?? g.latestStatus;
    } else if (category === 'counterexample_verified') {
      g.latestStatus = 'refuted_or_eliminated';
    } else if (category === 'true_negative') {
      g.latestStatus = 'true_negative';
    } else if (category === 'missing_receipt') {
      g.latestStatus = 'pending_verification';
    } else if (category === 'resource_wait') {
      g.latestStatus = 'waiting_for_resource';
    }

    // Multi-shard jobs within one (experimentId, replicateId) collapse into one attempt;
    // two real replicates under the same protocol stay separate!
    const sKey = shardGroupKeyFor(attempt);
    if (sKey) {
      if (seenShardGroupsForStall.has(sKey)) continue;
      seenShardGroupsForStall.add(sKey);
    }

    scientificAttempts += 1;
    const progress = isScientificProgressAttempt(attempt, category);
    if (progress) {
      validProgressEvents += 1;
      sinceScientificProgress = 0;
      lastProgressSeq = attempt.seq;
      if (category === 'counterexample_verified' || attempt.judgmentChange?.routeEliminated === true) {
        validNegativeProgressEvents += 1;
        eliminatedRoutes.push({
          seq: attempt.seq,
          hypothesisId: attempt.hypothesisId ?? null,
          target: attempt.judgmentChange?.targetId ?? attempt.hypothesisId ?? attempt.action,
          evidence: attempt.evidence ?? [],
        });
      }
    } else if (category !== 'resource_wait') {
      // Waiting for compute/scheduler is tracked separately and does not fabricate scientific failure.
      sinceScientificProgress += 1;
    }
  }

  const shardGroups = shardSummary(phaseLedger, state);
  const stalled = scientificAttempts > 0 && sinceScientificProgress >= staleAfter;
  const diagnosticLines = formatWorkbenchDiagnosticLines({
    shardGroups,
    stalled,
    sinceScientificProgress,
    outcomeCounts,
    eliminatedRoutes,
  });

  return {
    schema: 'pi-research-loop.scientific-progress.v1',
    diagnosticOnly: true,
    autoActionsTriggered: false,
    scientificAttempts,
    engineeringAttempts,
    sinceScientificProgress,
    stalled,
    staleThreshold: staleAfter,
    validProgressEvents,
    validNegativeProgressEvents,
    lastProgressSeq,
    outcomeCounts,
    eliminatedRoutes,
    postHocExplanations,
    groups: [...groups.values()],
    shardGroups,
    claimsTotal: Array.isArray(state?.claims) ? state.claims.length : 0,
    workbenchSummary: diagnosticLines.join('\n'),
  };
}

export function formatWorkbenchDiagnosticLines({ shardGroups = [], stalled = false, sinceScientificProgress = 0, outcomeCounts = {}, eliminatedRoutes = [] }) {
  const conflictGroup = shardGroups.find(g => g.methodJudgment === 'conflict');
  if (conflictGroup) {
    return [
      `执行：实验 ${conflictGroup.experimentId ?? conflictGroup.shardGroupId}${conflictGroup.replicateId ? ` (重复 ${conflictGroup.replicateId})` : ''} 检测到分片冲突或超清单分片。`,
      '科学判断：存在冲突回执，已保留全部历史记录，禁止用于确认性比较。',
      `下一步：${conflictGroup.nextStep}`,
    ];
  }
  const pendingGroup = shardGroups.find(g => g.methodJudgment === 'pending_verification');
  if (pendingGroup) {
    return [
      `执行：${pendingGroup.exitedCleanlyCount}/${pendingGroup.totalShards} 作业正常退出；提交回执仅 ${pendingGroup.verifiedReceiptCount}/${pendingGroup.totalShards} 可核。`,
      '科学判断：联合结论待核，尚不能用于确认性比较。',
      `下一步：${pendingGroup.nextStep}`,
    ];
  }
  const unfrozenGroup = shardGroups.find(g => g.methodJudgment === 'missing_frozen_manifest');
  if (unfrozenGroup) {
    return [
      `执行：分片组 ${unfrozenGroup.shardGroupId} 已核回执 ${unfrozenGroup.verifiedReceiptCount}/${unfrozenGroup.totalShards}，但缺少冻结分片清单。`,
      '科学判断：缺少冻结清单不能判定完整，尚不能用于确认性比较。',
      `下一步：${unfrozenGroup.nextStep}`,
    ];
  }
  const lines = [];
  if (stalled) {
    lines.push(`科学判断：连续 ${sinceScientificProgress} 次科研尝试未产生可追溯证据驱动的判断更新（工程调试不清零此计数）。`);
  } else if (eliminatedRoutes.length) {
    lines.push(`科学判断：已通过可追溯反例排除 ${eliminatedRoutes.length} 条路线，记录为有效科研进展。`);
  } else if ((outcomeCounts.unknown ?? 0) > 0) {
    lines.push('科学判断：部分尝试缺少充分分类信息，当前显示未知（不从 signal 猜测）。');
  } else {
    lines.push('科学判断：当前阶段无未解释的科研停滞。');
  }
  return lines;
}
