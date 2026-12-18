/**
 * Versioned evidence manifest builder, streaming verifier, and provenance
 * receipt resolver.
 *
 * Reads only regular files inside the authorized project root without
 * following symlinks, detects concurrent modification during reads, verifies
 * content by streaming SHA-256 (never filename/size/mtime), and distinguishes
 * verified / changed / missing / unchecked states.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { sha256Canonical } from './canonical-json.mjs';
import { isTestMarkedReceipt, modelsMatchIdentity, normalizeModelIdentity } from './model-identity.mjs';
import { readHostExecutionReceipt } from './host-receipts.mjs';

export const EVIDENCE_MANIFEST_SCHEMA = 'pi-research-loop.evidence-manifest.v1';
export const EVIDENCE_ROLES = Object.freeze(['primary', 'supporting', 'counterexample', 'protocol', 'artifact']);
export const SUPPORTING_EVIDENCE_ROLES = Object.freeze(['primary', 'supporting']);
export const EVIDENCE_STATUSES = Object.freeze(['verified', 'changed', 'missing', 'unchecked']);

const MAX_EVIDENCE_ITEMS = 40;
const DEFAULT_CHUNK_BYTES = 64 * 1024;
const DEFAULT_CHUNK_HASH_THRESHOLD = 1024 * 1024;
const SENSITIVE_PATH = /(?:^|\/)(?:\.env(?:\..*)?|\.git|\.ssh|\.aws|auth|credentials?|secrets?|id_rsa|id_ed25519|[^/]*\.(?:pem|key|p12|pfx))$/i;
const TRANSIENT_IO_CODES = new Set(['ETIMEDOUT', 'EAGAIN', 'EWOULDBLOCK', 'EBUSY', 'EACCES', 'EPERM', 'EIO', 'EMFILE', 'ENFILE', 'EINTR']);
const MISSING_IO_CODES = new Set(['ENOENT', 'ENOTDIR']);

export function normalizeEvidencePath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.length > 512) {
    throw new Error('evidence path must be a bounded nonempty string');
  }
  const value = rawPath.trim();
  if (/[\x00-\x1f\x7f\\]/.test(value)) throw new Error('evidence path contains invalid characters');
  if (path.isAbsolute(value) || value.startsWith('~') || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(value)) {
    throw new Error('evidence paths must be project-relative');
  }
  const normalized = path.posix.normalize(value);
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.split('/').includes('..')) {
    throw new Error('evidence paths must stay inside the project');
  }
  if (SENSITIVE_PATH.test(normalized)) {
    throw new Error('evidence path looks sensitive');
  }
  return normalized;
}

function assertCanonicalRoot(cwd, fsImpl = fs) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) throw new Error('cwd must be an absolute path');
  const real = fsImpl.realpathSync(cwd);
  return real;
}

function fileStamp(stat) {
  return JSON.stringify([stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs, stat.mode, stat.nlink]);
}

/**
 * Inspect and stream-hash one evidence file inside the authorized project root.
 * Never follows symlinks, rejects non-regular files and hardlink swaps, detects
 * concurrent modifications, and classifies verified / changed / missing / unchecked.
 */
export function inspectEvidenceFile(cwd, relPath, options = {}) {
  const fsImpl = options.fs ?? fs;
  const nowIso = (options.now ? new Date(options.now()) : new Date()).toISOString();
  const chunkBytes = Math.max(4096, Math.min(Number(options.chunkBytes) || DEFAULT_CHUNK_BYTES, 1024 * 1024));
  const chunkHashThreshold = Number.isFinite(options.chunkHashThreshold)
    ? Math.max(0, options.chunkHashThreshold)
    : DEFAULT_CHUNK_HASH_THRESHOLD;

  let normalizedPath;
  try {
    normalizedPath = normalizeEvidencePath(relPath);
  } catch (err) {
    return {
      path: String(relPath ?? ''),
      status: 'changed',
      reason: err.message,
      bytes: null,
      sha256: null,
      verifiedAt: nowIso,
    };
  }

  let root;
  try {
    root = assertCanonicalRoot(cwd, fsImpl);
  } catch (err) {
    return {
      path: normalizedPath,
      status: 'unchecked',
      reason: 'project_root_unreadable',
      errorCode: err.code ?? 'EROOT',
      bytes: null,
      sha256: null,
      verifiedAt: nowIso,
    };
  }

  // Walk every path segment under root without following symlinks.
  const parts = normalizedPath.split('/');
  let cursor = root;
  for (let i = 0; i < parts.length; i += 1) {
    cursor = path.join(cursor, parts[i]);
    let stat;
    try {
      stat = fsImpl.lstatSync(cursor);
    } catch (err) {
      if (MISSING_IO_CODES.has(err.code)) {
        return { path: normalizedPath, status: 'missing', reason: 'file_missing', errorCode: err.code, bytes: null, sha256: null, verifiedAt: nowIso };
      }
      if (TRANSIENT_IO_CODES.has(err.code)) {
        return { path: normalizedPath, status: 'unchecked', reason: 'transient_io_error', errorCode: err.code, bytes: null, sha256: null, verifiedAt: nowIso };
      }
      return { path: normalizedPath, status: 'unchecked', reason: 'stat_failed', errorCode: err.code ?? 'EIO', bytes: null, sha256: null, verifiedAt: nowIso };
    }
    if (stat.isSymbolicLink()) {
      return { path: normalizedPath, status: 'changed', reason: 'symlink_rejected', bytes: null, sha256: null, verifiedAt: nowIso };
    }
    if (i < parts.length - 1 && !stat.isDirectory()) {
      return { path: normalizedPath, status: 'changed', reason: 'non_directory_ancestor', bytes: null, sha256: null, verifiedAt: nowIso };
    }
  }

  const target = cursor;
  const rel = path.relative(root, target);
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
    return { path: normalizedPath, status: 'changed', reason: 'path_outside_project', bytes: null, sha256: null, verifiedAt: nowIso };
  }

  let fd;
  try {
    const before = fsImpl.lstatSync(target);
    if (before.isSymbolicLink() || !before.isFile()) {
      return { path: normalizedPath, status: 'changed', reason: 'non_regular_file', bytes: null, sha256: null, verifiedAt: nowIso };
    }
    if (before.nlink !== 1) {
      return { path: normalizedPath, status: 'changed', reason: 'hardlink_rejected', bytes: null, sha256: null, verifiedAt: nowIso };
    }

    const flags = fsImpl.constants.O_RDONLY | (fsImpl.constants.O_NOFOLLOW ?? 0) | (fsImpl.constants.O_NONBLOCK ?? 0);
    fd = fsImpl.openSync(target, flags);
    const opened = fsImpl.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.nlink !== 1) {
      return { path: normalizedPath, status: 'changed', reason: 'file_replaced_during_open', bytes: null, sha256: null, verifiedAt: nowIso };
    }

    const totalHasher = crypto.createHash('sha256');
    const recordChunks = opened.size >= chunkHashThreshold && opened.size > 0;
    const chunkHashes = recordChunks ? [] : undefined;
    const buf = Buffer.allocUnsafe(Math.min(chunkBytes, Math.max(opened.size, 1)));
    let totalRead = 0;
    let position = 0;

    while (true) {
      const n = fsImpl.readSync(fd, buf, 0, buf.length, position);
      if (!n) break;
      const slice = buf.subarray(0, n);
      totalHasher.update(slice);
      if (recordChunks) {
        chunkHashes.push('sha256:' + crypto.createHash('sha256').update(slice).digest('hex'));
      }
      totalRead += n;
      position += n;
      if (totalRead > opened.size) {
        return { path: normalizedPath, status: 'changed', reason: 'modified_during_read', bytes: null, sha256: null, verifiedAt: nowIso };
      }
    }

    const after = fsImpl.fstatSync(fd);
    const named = fsImpl.lstatSync(target);
    const realTarget = fsImpl.realpathSync(target);
    if (
      totalRead !== opened.size
      || fileStamp(before) !== fileStamp(after)
      || fileStamp(after) !== fileStamp(named)
      || named.isSymbolicLink()
      || realTarget !== target
    ) {
      return { path: normalizedPath, status: 'changed', reason: 'modified_during_read', bytes: null, sha256: null, verifiedAt: nowIso };
    }

    const digest = 'sha256:' + totalHasher.digest('hex');
    return {
      path: normalizedPath,
      status: 'verified',
      bytes: totalRead,
      sha256: digest,
      ...(recordChunks ? { chunkSize: chunkBytes, chunkHashes } : {}),
      verifiedAt: nowIso,
    };
  } catch (err) {
    if (MISSING_IO_CODES.has(err.code)) {
      return { path: normalizedPath, status: 'missing', reason: 'file_missing', errorCode: err.code, bytes: null, sha256: null, verifiedAt: nowIso };
    }
    if (err.code === 'ELOOP') {
      return { path: normalizedPath, status: 'changed', reason: 'symlink_rejected', errorCode: err.code, bytes: null, sha256: null, verifiedAt: nowIso };
    }
    if (TRANSIENT_IO_CODES.has(err.code)) {
      return { path: normalizedPath, status: 'unchecked', reason: 'transient_io_error', errorCode: err.code, bytes: null, sha256: null, verifiedAt: nowIso };
    }
    return { path: normalizedPath, status: 'unchecked', reason: 'read_error', errorCode: err.code ?? 'EIO', bytes: null, sha256: null, verifiedAt: nowIso };
  } finally {
    if (fd !== undefined) {
      try { fsImpl.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export function computeManifestDigest(entries) {
  const canonical = [...entries]
    .sort((a, b) => a.path.localeCompare(b.path) || a.role.localeCompare(b.role))
    .map(entry => ({
      path: entry.path,
      role: entry.role,
      required: entry.required === true,
      bytes: entry.bytes ?? null,
      sha256: entry.sha256 ?? null,
      ...(entry.chunkSize !== undefined ? { chunkSize: entry.chunkSize } : {}),
      ...(Array.isArray(entry.chunkHashes) ? { chunkHashes: entry.chunkHashes } : {}),
    }));
  return sha256Canonical({ schema: EVIDENCE_MANIFEST_SCHEMA, version: 1, entries: canonical });
}

function summarizeEntries(entries) {
  const summary = {
    total: entries.length,
    verified: 0,
    changed: 0,
    missing: 0,
    unchecked: 0,
    requiredTotal: 0,
    requiredVerified: 0,
    requiredChanged: 0,
    requiredMissing: 0,
    requiredUnchecked: 0,
    requiredSupportingTotal: 0,
    requiredSupportingVerified: 0,
    requiredSupportingChanged: 0,
    requiredSupportingMissing: 0,
    requiredSupportingUnchecked: 0,
  };
  for (const e of entries) {
    if (e.status === 'verified') summary.verified += 1;
    else if (e.status === 'changed') summary.changed += 1;
    else if (e.status === 'missing') summary.missing += 1;
    else summary.unchecked += 1;

    if (e.required === true) {
      summary.requiredTotal += 1;
      if (e.status === 'verified') summary.requiredVerified += 1;
      else if (e.status === 'changed') summary.requiredChanged += 1;
      else if (e.status === 'missing') summary.requiredMissing += 1;
      else summary.requiredUnchecked += 1;

      if (SUPPORTING_EVIDENCE_ROLES.includes(e.role ?? 'primary')) {
        summary.requiredSupportingTotal += 1;
        if (e.status === 'verified') summary.requiredSupportingVerified += 1;
        else if (e.status === 'changed') summary.requiredSupportingChanged += 1;
        else if (e.status === 'missing') summary.requiredSupportingMissing += 1;
        else summary.requiredSupportingUnchecked += 1;
      }
    }
  }
  return summary;
}

/**
 * Build a versioned evidence manifest from string paths or structured specs:
 *   - string: treated as { path, role: 'primary', required: true }
 *   - object: { path, role?, required? }
 */
export function buildEvidenceManifest(cwd, items = [], options = {}) {
  if (!Array.isArray(items)) throw new Error('evidence items must be an array');
  if (items.length > MAX_EVIDENCE_ITEMS) throw new Error(`evidence manifest exceeds ${MAX_EVIDENCE_ITEMS} items`);
  const checkedAt = (options.now ? new Date(options.now()) : new Date()).toISOString();

  const seen = new Map();
  for (const raw of items) {
    const spec = typeof raw === 'string'
      ? { path: raw, role: 'primary', required: true }
      : (raw && typeof raw === 'object' ? raw : null);
    if (!spec) throw new Error('invalid evidence manifest item');
    const normalizedPath = normalizeEvidencePath(spec.path);
    const role = spec.role === undefined ? 'primary' : String(spec.role);
    if (!EVIDENCE_ROLES.includes(role)) throw new Error(`invalid evidence role: ${role}`);
    const required = spec.required === undefined ? true : Boolean(spec.required);
    const key = `${normalizedPath}::${role}`;
    if (seen.has(key)) {
      seen.get(key).required = seen.get(key).required || required;
    } else {
      seen.set(key, { path: normalizedPath, role, required });
    }
  }

  const orderedSpecs = [...seen.values()].sort((a, b) => a.path.localeCompare(b.path) || a.role.localeCompare(b.role));
  const entries = orderedSpecs.map(spec => {
    const inspected = inspectEvidenceFile(cwd, spec.path, options);
    return {
      path: spec.path,
      role: spec.role,
      required: spec.required,
      bytes: inspected.bytes,
      sha256: inspected.sha256,
      ...(inspected.chunkSize !== undefined ? { chunkSize: inspected.chunkSize } : {}),
      ...(inspected.chunkHashes !== undefined ? { chunkHashes: inspected.chunkHashes } : {}),
      verifiedAt: inspected.verifiedAt,
      status: inspected.status,
      ...(inspected.reason ? { reason: inspected.reason } : {}),
      ...(inspected.errorCode ? { errorCode: inspected.errorCode } : {}),
    };
  });

  const manifestDigest = computeManifestDigest(entries);
  const summary = summarizeEntries(entries);
  return {
    schema: EVIDENCE_MANIFEST_SCHEMA,
    version: 1,
    entries,
    manifestDigest,
    checkedAt,
    summary,
  };
}

/**
 * Re-verify an existing versioned manifest against actual disk bytes (or an
 * immutable verified snapshot root if supplied). Never trusts stored hashes alone.
 */
export function verifyEvidenceManifest(cwd, manifest, options = {}) {
  const checkedAt = (options.now ? new Date(options.now()) : new Date()).toISOString();
  if (!manifest || typeof manifest !== 'object' || manifest.schema !== EVIDENCE_MANIFEST_SCHEMA || !Array.isArray(manifest.entries)) {
    return {
      status: 'unchecked',
      valid: false,
      legacyOrMalformed: true,
      reason: 'missing_or_invalid_evidence_manifest',
      checkedAt,
      manifestDigest: null,
      entries: [],
      affectedRequiredPaths: [],
      confirmedInvalidation: false,
      summary: summarizeEntries([]),
    };
  }

  const expectedDigest = computeManifestDigest(manifest.entries);
  if (manifest.manifestDigest !== expectedDigest) {
    return {
      status: 'changed',
      valid: false,
      reason: 'manifest_digest_tampered',
      checkedAt,
      manifestDigest: manifest.manifestDigest ?? null,
      entries: [],
      affectedRequiredPaths: manifest.entries.filter(e => e?.required !== false).map(e => String(e?.path ?? '')),
      confirmedInvalidation: true,
      summary: summarizeEntries([]),
    };
  }

  const sourceRoot = typeof options.immutableSnapshotDir === 'string' && path.isAbsolute(options.immutableSnapshotDir)
    ? options.immutableSnapshotDir
    : cwd;

  const verifiedEntries = [];
  const affectedRequiredPaths = [];
  const confirmedAffectedPaths = [];
  let hasRequiredMissing = false;
  let hasRequiredChanged = false;
  let hasRequiredUnchecked = false;

  for (const entry of manifest.entries) {
    // Legacy entries lacking explicit required boolean default to required: true.
    const required = entry.required !== false;
    const live = inspectEvidenceFile(sourceRoot, entry.path, options);
    let status = live.status;
    let reason = live.reason;

    if (entry.status !== 'verified' || !entry.sha256) {
      // Manifest itself recorded a missing/changed/unchecked artifact.
      if (live.status === 'missing') {
        status = 'missing';
        reason = 'file_missing';
      } else if (live.status === 'unchecked') {
        status = 'unchecked';
      } else {
        status = 'changed';
        reason = 'manifest_entry_was_not_verified';
      }
    } else if (live.status === 'verified') {
      if (live.sha256 !== entry.sha256 || live.bytes !== entry.bytes) {
        status = 'changed';
        reason = 'content_hash_mismatch';
      } else if (Array.isArray(entry.chunkHashes) && Array.isArray(live.chunkHashes)
        && JSON.stringify(entry.chunkHashes) !== JSON.stringify(live.chunkHashes)) {
        status = 'changed';
        reason = 'chunk_hash_mismatch';
      }
    }

    const row = {
      path: entry.path,
      role: entry.role ?? 'primary',
      required,
      expectedBytes: entry.bytes ?? null,
      expectedSha256: entry.sha256 ?? null,
      bytes: live.bytes,
      sha256: live.sha256,
      status,
      ...(reason ? { reason } : {}),
      ...(live.errorCode ? { errorCode: live.errorCode } : {}),
      verifiedAt: checkedAt,
    };
    verifiedEntries.push(row);

    if (required && status !== 'verified') {
      affectedRequiredPaths.push(entry.path);
      if (status === 'missing') {
        hasRequiredMissing = true;
        confirmedAffectedPaths.push(entry.path);
      } else if (status === 'changed') {
        hasRequiredChanged = true;
        confirmedAffectedPaths.push(entry.path);
      } else {
        hasRequiredUnchecked = true;
      }
    }
  }

  const summary = summarizeEntries(verifiedEntries);
  const missingRequiredSupporting = summary.requiredTotal === 0 || summary.requiredSupportingTotal === 0;
  const confirmedInvalidation = hasRequiredMissing || hasRequiredChanged || missingRequiredSupporting;
  let overallStatus = 'verified';
  let reason = null;
  if (summary.requiredTotal === 0) {
    overallStatus = 'missing';
    reason = 'no_required_evidence';
  } else if (summary.requiredSupportingTotal === 0) {
    overallStatus = 'missing';
    reason = 'no_required_supporting_evidence';
  } else if (hasRequiredChanged) {
    overallStatus = 'changed';
  } else if (hasRequiredMissing) {
    overallStatus = 'missing';
  } else if (hasRequiredUnchecked) {
    overallStatus = 'unchecked';
  }

  return {
    status: overallStatus,
    valid: overallStatus === 'verified'
      && summary.requiredTotal > 0
      && summary.requiredSupportingTotal > 0
      && summary.requiredSupportingVerified > 0,
    ...(reason ? { reason } : {}),
    confirmedInvalidation,
    transientUnchecked: !confirmedInvalidation && hasRequiredUnchecked,
    manifestDigest: manifest.manifestDigest,
    checkedAt,
    entries: verifiedEntries,
    affectedRequiredPaths,
    confirmedAffectedPaths,
    summary,
  };
}

/**
 * Resolve host-controlled provenance receipts for a claim revision & manifest.
 * Fails closed and reports exact gaps; never fabricates placeholder reviewers.
 */
export function resolveClaimProvenance(cwd, charterHash, claim, refs = {}, options = {}) {
  const gaps = [];
  const claimId = claim?.id;
  const claimRevision = Number(claim?.revision);
  const manifestDigest = claim?.evidenceManifest?.manifestDigest ?? null;

  if (!claimId || !Number.isInteger(claimRevision) || claimRevision < 1 || !manifestDigest) {
    return {
      ok: false,
      gaps: ['claim missing versioned revision or evidenceManifestDigest'],
      author: null,
      reviews: [],
      counterexample: null,
      resolutions: new Map(),
    };
  }

  const validateBinding = (label, receipt, expectedKind) => {
    if (!receipt) {
      gaps.push(`${label}: missing host execution receipt`);
      return null;
    }
    if (isTestMarkedReceipt(receipt)) {
      gaps.push(`${label}: test-marked receipt rejected in production`);
      return null;
    }
    if (receipt.receiptSource !== 'research-host') {
      gaps.push(`${label}: untrusted receiptSource (${receipt.receiptSource ?? 'missing'})`);
      return null;
    }
    if (receipt.kind !== expectedKind) {
      gaps.push(`${label}: receipt kind mismatch (expected ${expectedKind}, got ${receipt.kind ?? 'missing'})`);
      return null;
    }
    if (receipt.claimId !== claimId || receipt.claimRevision !== claimRevision) {
      gaps.push(`${label}: receipt does not match claim ${claimId} revision ${claimRevision}`);
      return null;
    }
    if (receipt.manifestDigest !== manifestDigest) {
      gaps.push(`${label}: receipt manifestDigest does not match current evidence manifest`);
      return null;
    }
    if (receipt.executionStatus !== 'completed') {
      gaps.push(`${label}: executionStatus is ${receipt.executionStatus ?? 'unknown'}, expected completed`);
    }
    const modelInfo = normalizeModelIdentity(receipt.observedModel, receipt.observedProvider);
    if (!receipt.observedModel || !modelInfo.known) {
      gaps.push(`${label}: observed model identity missing or unmapped family (${receipt.observedModel ?? 'missing'})`);
    }
    const mismatch = receipt.routeMismatch === true
      || (receipt.requestedModel && receipt.observedModel && !modelsMatchIdentity(receipt.requestedModel, receipt.observedModel));
    if (mismatch) {
      const res = receipt.routeMismatchResolution;
      const resolved = res && res.verified === true
        && res.actualObservedModel === receipt.observedModel
        && res.independenceRechecked === true
        && res.authorizationRechecked === true;
      if (!resolved) {
        gaps.push(`${label}: requested model (${receipt.requestedModel}) differs from observed model (${receipt.observedModel}); route mismatch unresolved`);
      }
    }
    return {
      receiptId: receipt.receiptId,
      receiptDigest: receipt.receiptDigest,
      receiptSource: receipt.receiptSource,
      executionStatus: receipt.executionStatus,
      provider: modelInfo.provider,
      observedModel: receipt.observedModel,
      family: modelInfo.family,
      knownFamily: modelInfo.known,
      raw: receipt,
    };
  };

  // 1. Author receipt
  const authorReceiptId = refs.authorReceiptId ?? refs.authorRef?.receiptId ?? null;
  let author = null;
  if (!authorReceiptId) {
    gaps.push('author: missing host execution receipt reference (authorReceiptId)');
  } else {
    const loaded = readHostExecutionReceipt(cwd, charterHash, authorReceiptId, options);
    if (!loaded.ok) gaps.push(`author (${authorReceiptId}): ${loaded.reason}`);
    else author = validateBinding(`author (${authorReceiptId})`, loaded.receipt, 'author');
  }

  // 2. Reviewer / juror receipts (must be explicit host receipts, never placeholders)
  const rawReviewRefs = Array.isArray(refs.reviewReceiptIds)
    ? refs.reviewReceiptIds
    : Array.isArray(refs.jury)
      ? refs.jury.map(item => (typeof item === 'string' ? item : item?.receiptId ?? item?.hostReceiptId ?? null))
      : [];
  const reviews = [];
  const seenReviewReceiptIds = new Set();
  const seenReviewerIds = new Set();

  if (!rawReviewRefs.length) {
    gaps.push('jury: missing host reviewer receipt references');
  }
  for (let i = 0; i < rawReviewRefs.length; i += 1) {
    const rid = rawReviewRefs[i];
    if (typeof rid !== 'string' || !rid.trim()) {
      gaps.push(`jury[${i}]: missing host execution receipt reference (unverified self-reported juror rejected)`);
      continue;
    }
    if (seenReviewReceiptIds.has(rid)) {
      gaps.push(`jury[${i}]: duplicate reviewer receiptId (${rid})`);
      continue;
    }
    seenReviewReceiptIds.add(rid);
    const loaded = readHostExecutionReceipt(cwd, charterHash, rid, options);
    if (!loaded.ok) {
      gaps.push(`jury[${i}] (${rid}): ${loaded.reason}`);
      continue;
    }
    const resolved = validateBinding(`jury[${i}] (${rid})`, loaded.receipt, 'review');
    if (resolved) {
      const reviewerId = loaded.receipt.reviewerId ?? rid;
      if (seenReviewerIds.has(reviewerId)) {
        gaps.push(`jury[${i}] (${rid}): duplicate reviewer identity (${reviewerId})`);
      } else {
        seenReviewerIds.add(reviewerId);
      }
      reviews.push(resolved);
    }
  }

  // 3. Counterexample check receipt
  const ceReceiptId = refs.counterexampleReceiptId ?? refs.counterexample?.receiptId ?? refs.counterexample?.hostReceiptId ?? null;
  let counterexample = null;
  if (!ceReceiptId) {
    gaps.push('counterexample: missing host execution receipt reference (oral or unverified check rejected)');
  } else {
    const loaded = readHostExecutionReceipt(cwd, charterHash, ceReceiptId, options);
    if (!loaded.ok) gaps.push(`counterexample (${ceReceiptId}): ${loaded.reason}`);
    else counterexample = validateBinding(`counterexample (${ceReceiptId})`, loaded.receipt, 'counterexample');
  }

  // 4. Optional objection resolution receipts
  const resolutions = new Map();
  const resIds = Array.isArray(refs.objectionResolutionReceiptIds) ? refs.objectionResolutionReceiptIds : [];
  for (const rid of resIds) {
    if (typeof rid !== 'string' || !rid.trim()) continue;
    const loaded = readHostExecutionReceipt(cwd, charterHash, rid, options);
    if (!loaded.ok) {
      gaps.push(`objection_resolution (${rid}): ${loaded.reason}`);
      continue;
    }
    const resolved = validateBinding(`objection_resolution (${rid})`, loaded.receipt, 'objection_resolution');
    if (resolved) {
      const indId = loaded.receipt.independentReviewReceiptId;
      const indLoaded = readHostExecutionReceipt(cwd, charterHash, indId, options);
      if (!indLoaded.ok) {
        gaps.push(`objection_resolution (${rid}): independent review receipt missing (${indId}: ${indLoaded.reason})`);
      } else {
        const indResolved = validateBinding(`objection_resolution_independent_review (${indId})`, indLoaded.receipt, 'review');
        if (indResolved) {
          resolutions.set(loaded.receipt.objectionId, { resolution: resolved, independentReview: indResolved });
        }
      }
    }
  }

  return {
    ok: gaps.length === 0,
    gaps,
    author,
    reviews,
    counterexample,
    resolutions,
  };
}
