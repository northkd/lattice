/**
 * Project-local on-demand research knowledge view and derived cache (WP 6 / C1).
 *
 * Strictly read-only with respect to authoritative scientific records:
 * - Derives structured insights from existing state.json + live evidence checks
 *   (`evaluateClaimEffectiveState(..., { verifyFiles: true })`).
 * - Separates currently effective verified insights, pending hypotheses,
 *   historically invalidated items, and user preferences.
 * - Never writes back to state.json, claims, authorizations, or pre-registration
 *   records. Never shares across projects by default.
 * - Derived cache (.pi/research-loop/cache/knowledge-view.json) uses version
 *   CAS under the scientific record lock: concurrent older writes never
 *   overwrite a newer cache; cache is always deletable and rebuildable.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { withScientificRecordLock } from './adoption.mjs';
import { sha256Canonical } from './canonical-json.mjs';
import { evaluateClaimEffectiveState, rootDir, sha256 } from './ledger.mjs';

export const KNOWLEDGE_VIEW_SCHEMA = 'pi-research-loop.knowledge-view.v1';
export const KNOWLEDGE_CACHE_SCHEMA = 'pi-research-loop.knowledge-cache.v1';
const MAX_CACHE_BYTES = 1024 * 1024;

function canonicalCwd(cwd) {
  if (typeof cwd !== 'string' || !cwd.trim()) throw new Error('project cwd is required');
  return fs.realpathSync(cwd);
}

function assertProjectLocalBoundary(projectCwd, options = {}) {
  const canonical = canonicalCwd(projectCwd);
  if (options.crossProject === true || options.allowCrossProject === true) {
    throw new Error('cross-project knowledge sharing is disabled; knowledge views are strictly project-local');
  }
  if (typeof options.sourceCwd === 'string' && options.sourceCwd.trim()) {
    const sourceCanonical = fs.realpathSync(options.sourceCwd);
    if (sourceCanonical !== canonical) {
      throw new Error(`cross-project access denied: sourceCwd (${sourceCanonical}) differs from current project (${canonical})`);
    }
  }
  if (Array.isArray(options.externalSources) && options.externalSources.length > 0) {
    throw new Error('cross-project external sources are prohibited in project-local knowledge views');
  }
  return canonical;
}

function assertNoSymlinkInside(baseDir, targetPath) {
  const rel = path.relative(baseDir, targetPath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('knowledge cache path escapes project directory');
  }
  let cursor = baseDir;
  for (const part of rel.split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part);
    try {
      const stat = fs.lstatSync(cursor);
      if (stat.isSymbolicLink()) throw new Error(`knowledge cache path contains symlink: ${part}`);
    } catch (err) {
      if (err.code === 'ENOENT') return;
      throw err;
    }
  }
}

export function knowledgeCachePath(cwd) {
  const canonical = canonicalCwd(cwd);
  return path.join(rootDir(canonical), 'cache', 'knowledge-view.json');
}

function computeSourceBaseVersion(charterHash, state, evaluatedClaims) {
  return sha256Canonical({
    charterHash,
    charterRevision: state?.charter?.revision ?? null,
    claims: evaluatedClaims.map(({ claim, effective }) => ({
      id: claim?.id ?? null,
      revision: claim?.revision ?? 1,
      status: claim?.status ?? null,
      acceptanceVersion: claim?.acceptance?.acceptanceVersion ?? null,
      acceptanceVerdict: claim?.acceptance?.verdict ?? null,
      manifestDigest: claim?.evidenceManifest?.manifestDigest ?? null,
      effectiveAcceptanceStatus: effective.acceptanceStatus,
      effectiveEvidenceStatus: effective.evidenceStatus,
    })),
    protocols: (Array.isArray(state?.protocols) ? state.protocols : (Array.isArray(state?.studyProtocols) ? state.studyProtocols : [])).map(p => ({
      protocolId: p?.protocolId ?? null,
      version: p?.version ?? null,
      frozen: p?.frozen === true,
      postHoc: p?.postHoc === true,
    })),
    userPreferences: {
      constraints: Array.isArray(state?.charter?.constraints) ? state.charter.constraints : [],
      nonGoals: Array.isArray(state?.charter?.nonGoals) ? state.charter.nonGoals : [],
      explicit: Array.isArray(state?.userPreferences) ? state.userPreferences : [],
    },
  });
}

function normalizeStringArray(value) {
  if (!Array.isArray(value)) return [];
  return value.filter(v => typeof v === 'string' && v.trim()).map(v => v.trim());
}

/**
 * Build a read-only project-local knowledge view from existing state records
 * and live evidence verification. Never mutates state or source records.
 */
export function buildProjectKnowledgeView(cwd, state, options = {}) {
  const canonical = assertProjectLocalBoundary(cwd, options);
  if (!state || typeof state !== 'object') throw new Error('research state is required');

  const nowIso = (options.now ? new Date(options.now()) : new Date()).toISOString();
  const charterHash = state.charter ? sha256(state.charter) : null;
  const claims = Array.isArray(state.claims) ? state.claims : [];

  const evaluated = claims.map(claim => ({
    claim,
    effective: evaluateClaimEffectiveState(canonical, state, claim?.id, {
      ...options,
      verifyFiles: true,
      readOnly: true,
    }),
  }));

  const verifiedInsights = [];
  const pendingHypotheses = [];
  const historicalInvalidated = [];

  for (const { claim, effective } of evaluated) {
    if (!claim || typeof claim !== 'object') continue;
    const baseEntry = {
      sourceClaimId: claim.id,
      sourceClaimRevision: claim.revision ?? 1,
      sourceAcceptanceVersion: claim.acceptance?.acceptanceVersion ?? null,
      evidenceManifestDigest: claim.evidenceManifest?.manifestDigest ?? null,
      evidencePaths: Array.isArray(claim.evidence) ? [...claim.evidence] : [],
      applicableConditions: normalizeStringArray(claim.applicableConditions ?? claim.scope),
      counterexamplesOrLimitations: normalizeStringArray(claim.limitations),
      lastVerifiedAt: effective.evidenceCheckedAt ?? nowIso,
    };

    if (effective.internallyAccepted === true && effective.evidenceStatus === 'verified') {
      verifiedInsights.push({
        insight: claim.statement,
        ...baseEntry,
        sourceValid: true,
        acceptanceStatus: effective.acceptanceStatus,
      });
    } else if (
      ['invalidated', 'unchecked', 'fault', 'superseded', 'legacy_unverified'].includes(effective.acceptanceStatus)
      || claim.acceptance?.verdict === 'accepted'
    ) {
      historicalInvalidated.push({
        insight: claim.statement,
        ...baseEntry,
        sourceValid: false,
        acceptanceStatus: effective.acceptanceStatus,
        evidenceStatus: effective.evidenceStatus,
        affectedPaths: Array.isArray(effective.affectedPaths) ? [...effective.affectedPaths] : [],
        diagnostics: Array.isArray(effective.diagnostics) ? [...effective.diagnostics] : [],
      });
    } else {
      pendingHypotheses.push({
        kind: 'claim',
        statement: claim.statement,
        scientificStatus: claim.status ?? 'undetermined',
        ...baseEntry,
        sourceValid: false,
        acceptanceStatus: effective.acceptanceStatus,
      });
    }
  }

  const protocolList = Array.isArray(state.protocols) ? state.protocols : (Array.isArray(state.studyProtocols) ? state.studyProtocols : []);
  for (const protocol of protocolList) {
    if (!protocol || typeof protocol !== 'object') continue;
    pendingHypotheses.push({
      kind: 'study_protocol',
      protocolId: protocol.protocolId,
      version: protocol.version,
      studyType: protocol.studyType,
      statement: protocol.spec?.claimStatement ?? protocol.claimStatement ?? protocol.protocolId,
      frozen: protocol.frozen === true,
      postHoc: protocol.postHoc === true,
      sourceValid: false,
    });
  }

  const userPreferences = {
    constraints: normalizeStringArray(state.charter?.constraints),
    nonGoals: normalizeStringArray(state.charter?.nonGoals),
    explicitPreferences: normalizeStringArray(state.userPreferences),
    separatedFromScientificConclusions: true,
  };

  const baseVersion = computeSourceBaseVersion(charterHash, state, evaluated);

  return {
    schema: KNOWLEDGE_VIEW_SCHEMA,
    projectLocalOnly: true,
    crossProjectSharing: false,
    readOnlyView: true,
    mutatedSourceRecords: false,
    compileSucceededDoesNotProveSourceValid: true,
    cwd: canonical,
    charterHash,
    charterRevision: state.charter?.revision ?? null,
    baseVersion,
    generatedAt: nowIso,
    verifiedInsights,
    pendingHypotheses,
    historicalInvalidated,
    userPreferences,
    counts: {
      verifiedInsights: verifiedInsights.length,
      pendingHypotheses: pendingHypotheses.length,
      historicalInvalidated: historicalInvalidated.length,
    },
  };
}

function readRawCacheFile(canonical) {
  const file = knowledgeCachePath(canonical);
  assertNoSymlinkInside(canonical, file);
  let fd;
  try {
    const before = fs.lstatSync(file);
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > MAX_CACHE_BYTES) {
      return { exists: true, corrupt: true, error: 'knowledge-cache-unsafe', record: null };
    }
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const buf = Buffer.alloc(before.size);
    let read = 0;
    while (read < before.size) {
      const n = fs.readSync(fd, buf, read, before.size - read, read);
      if (!n) break;
      read += n;
    }
    const parsed = JSON.parse(buf.subarray(0, read).toString('utf8'));
    if (
      !parsed || parsed.schema !== KNOWLEDGE_CACHE_SCHEMA
      || parsed.cwd !== canonical
      || !Number.isSafeInteger(parsed.cacheVersion)
      || typeof parsed.baseVersion !== 'string'
      || !parsed.view
    ) {
      return { exists: true, corrupt: true, error: 'knowledge-cache-invalid', record: null };
    }
    return { exists: true, corrupt: false, record: parsed };
  } catch (err) {
    if (err.code === 'ENOENT') return { exists: false, corrupt: false, record: null };
    return { exists: true, corrupt: true, error: err.code ?? err.message, record: null };
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/**
 * Atomically write a derived project-local knowledge cache with base-version
 * CAS inside the scientific record lock.
 *
 * - On concurrent conflict (expectedCacheVersion mismatch, expectedBaseVersion
 *   mismatch, or older view timestamp), keeps the newer cache untouched and
 *   returns `{ written: false, conflict: true, regenerateRequired: true }`.
 * - Never writes back to state.json, claims, authorizations, or protocols.
 */
export function writeProjectKnowledgeCache(cwd, state, options = {}) {
  const canonical = assertProjectLocalBoundary(cwd, options);
  return withScientificRecordLock(canonical, () => {
    const file = knowledgeCachePath(canonical);
    assertNoSymlinkInside(canonical, file);

    const existing = readRawCacheFile(canonical);
    const liveView = buildProjectKnowledgeView(canonical, state, options);
    const candidateView = options.precomputedView ?? liveView;

    if (existing.exists && !existing.corrupt && existing.record) {
      const current = existing.record;
      if (options.expectedCacheVersion !== undefined && current.cacheVersion !== options.expectedCacheVersion) {
        return {
          written: false,
          conflict: true,
          regenerateRequired: true,
          reason: 'cache_version_conflict',
          currentCacheVersion: current.cacheVersion,
          currentBaseVersion: current.baseVersion,
          currentCache: current,
          mutatedSourceRecords: false,
        };
      }
      if (options.expectedBaseVersion !== undefined && current.baseVersion !== options.expectedBaseVersion) {
        return {
          written: false,
          conflict: true,
          regenerateRequired: true,
          reason: 'base_version_conflict',
          currentCacheVersion: current.cacheVersion,
          currentBaseVersion: current.baseVersion,
          currentCache: current,
          mutatedSourceRecords: false,
        };
      }
      const incomingTs = Date.parse(candidateView.generatedAt ?? '');
      const existingTs = Date.parse(current.view?.generatedAt ?? current.writtenAt ?? '');
      if (Number.isFinite(incomingTs) && Number.isFinite(existingTs) && incomingTs < existingTs) {
        return {
          written: false,
          conflict: true,
          regenerateRequired: true,
          reason: 'older_snapshot_cannot_overwrite_newer_cache',
          currentCacheVersion: current.cacheVersion,
          currentBaseVersion: current.baseVersion,
          currentCache: current,
          mutatedSourceRecords: false,
        };
      }
    }

    // Also guard against a stale precomputedView whose baseVersion no longer matches live state.
    if (options.precomputedView && candidateView.baseVersion !== liveView.baseVersion) {
      return {
        written: false,
        conflict: true,
        regenerateRequired: true,
        reason: 'source_state_changed_since_view_build',
        currentCacheVersion: existing.record?.cacheVersion ?? 0,
        currentBaseVersion: liveView.baseVersion,
        currentCache: existing.record ?? null,
        mutatedSourceRecords: false,
      };
    }

    const nextCacheVersion = (existing.record?.cacheVersion ?? 0) + 1;
    const writtenAt = (options.now ? new Date(options.now()) : new Date()).toISOString();
    const record = {
      schema: KNOWLEDGE_CACHE_SCHEMA,
      cwd: canonical,
      charterHash: candidateView.charterHash,
      cacheVersion: nextCacheVersion,
      baseVersion: candidateView.baseVersion,
      writtenAt,
      deletableAndRebuildable: true,
      compileSucceededDoesNotProveSourceValid: true,
      view: candidateView,
    };

    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = path.join(dir, `.knowledge-view.${randomUUID()}.tmp`);
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(record, null, 2) + '\n');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try { fs.renameSync(tmp, file); }
    catch (err) { try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ } throw err; }
    const dirFd = fs.openSync(dir, 'r');
    try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }

    return {
      written: true,
      conflict: false,
      regenerateRequired: false,
      cacheVersion: nextCacheVersion,
      baseVersion: candidateView.baseVersion,
      cachePath: '.pi/research-loop/cache/knowledge-view.json',
      mutatedSourceRecords: false,
      record,
    };
  });
}

/**
 * Read the derived cache and live-verify cached insights against current state
 * and disk evidence ("compile succeeded does not prove source is still valid").
 * Any invalidated source is moved out of verifiedInsights into historicalInvalidated.
 */
export function readProjectKnowledgeCache(cwd, state = null, options = {}) {
  const canonical = assertProjectLocalBoundary(cwd, options);
  const raw = readRawCacheFile(canonical);
  if (!raw.exists) {
    return {
      exists: false,
      corrupt: false,
      rebuildable: true,
      compileSucceededDoesNotProveSourceValid: true,
      cache: null,
      view: null,
    };
  }
  if (raw.corrupt) {
    return {
      exists: true,
      corrupt: true,
      error: raw.error,
      rebuildable: true,
      regenerateRequired: true,
      compileSucceededDoesNotProveSourceValid: true,
      cache: null,
      view: null,
    };
  }

  const record = structuredClone(raw.record);
  const view = structuredClone(record.view);
  let stale = false;
  const invalidatedClaimIds = [];

  if (state && options.revalidate !== false) {
    const liveValid = [];
    const movedInvalid = Array.isArray(view.historicalInvalidated) ? [...view.historicalInvalidated] : [];
    const nowIso = (options.now ? new Date(options.now()) : new Date()).toISOString();

    for (const item of (Array.isArray(view.verifiedInsights) ? view.verifiedInsights : [])) {
      const effective = evaluateClaimEffectiveState(canonical, state, item.sourceClaimId, {
        ...options,
        verifyFiles: true,
      });
      if (effective.internallyAccepted === true && effective.evidenceStatus === 'verified') {
        liveValid.push({
          ...item,
          lastVerifiedAt: effective.evidenceCheckedAt ?? nowIso,
          sourceValid: true,
        });
      } else {
        stale = true;
        invalidatedClaimIds.push(item.sourceClaimId);
        movedInvalid.push({
          ...item,
          sourceValid: false,
          acceptanceStatus: effective.acceptanceStatus,
          evidenceStatus: effective.evidenceStatus,
          affectedPaths: Array.isArray(effective.affectedPaths) ? [...effective.affectedPaths] : [],
          diagnostics: Array.isArray(effective.diagnostics) ? [...effective.diagnostics] : [],
          lastVerifiedAt: effective.evidenceCheckedAt ?? nowIso,
          removedFromVerifiedInsightsAt: nowIso,
        });
      }
    }

    view.verifiedInsights = liveValid;
    view.historicalInvalidated = movedInvalid;
    view.counts = {
      verifiedInsights: liveValid.length,
      pendingHypotheses: Array.isArray(view.pendingHypotheses) ? view.pendingHypotheses.length : 0,
      historicalInvalidated: movedInvalid.length,
    };
  }

  return {
    exists: true,
    corrupt: false,
    stale,
    regenerateRequired: stale,
    invalidatedClaimIds,
    cacheVersion: record.cacheVersion,
    baseVersion: record.baseVersion,
    compileSucceededDoesNotProveSourceValid: true,
    rebuildable: true,
    cache: record,
    view,
  };
}

export function deleteProjectKnowledgeCache(cwd) {
  const canonical = canonicalCwd(cwd);
  const file = knowledgeCachePath(canonical);
  assertNoSymlinkInside(canonical, file);
  let deleted = false;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error('knowledge cache file is unsafe');
    }
    fs.unlinkSync(file);
    deleted = true;
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  return {
    deleted,
    rebuildable: true,
    sourceRecordsUntouched: true,
  };
}
