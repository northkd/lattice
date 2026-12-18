/**
 * High-stakes review trigger mapping & manuscript delivery cold-read /
 * independent evidence audit (WP 6 / C2).
 *
 * - Maps three high-stakes triggers onto existing review roles
 *   (`research-critic`, `evidence-auditor`) with zero new permanent roles and
 *   without waiving any existing mandatory gate.
 * - Reuses existing verified reviews when (charterHash, role, materialsDigest,
 *   questionDigest) match and source evidence remains valid.
 * - Optional manuscript cold-read accepts ONLY project-local manuscript files
 *   and bounded target objective; blocks author-side memory/summaries and
 *   cross-project materials.
 * - Downgrades to `ordinary_reading` (`strictColdRead: false`) whenever the
 *   host cannot verify strict isolation.
 * - Enforces non-interchangeability between cold-read and independent evidence
 *   audit of raw data.
 */
import fs from 'node:fs';
import path from 'node:path';
import { sha256Canonical } from './canonical-json.mjs';
import { buildEvidenceManifest, inspectEvidenceFile } from './evidence-manifest.mjs';
import { readHostColdReadIsolationReceipt } from './host-receipts.mjs';
import { sha256 } from './ledger.mjs';

export const REVIEW_TRIGGER_TYPES = Object.freeze([
  'high_cost_experiment_launch',
  'core_conclusion_adopt_or_overturn',
  'full_manuscript_delivery',
]);

const TRIGGER_ROLE_MAP = Object.freeze({
  high_cost_experiment_launch: {
    roles: ['research-critic', 'evidence-auditor'],
    mandatoryGatesPreserved: ['preregister', 'budget-and-scope-check'],
    purpose: 'Review experimental design, falsifiability, budget threshold, and non-repeatable risk before launching high-cost runs.',
  },
  core_conclusion_adopt_or_overturn: {
    roles: ['research-critic', 'evidence-auditor'],
    mandatoryGatesPreserved: ['review-gate', 'claim-gate'],
    purpose: 'Cross-family adversarial check and raw evidence verification before adopting or overturning a core scientific conclusion.',
  },
  full_manuscript_delivery: {
    roles: ['research-critic', 'evidence-auditor'],
    optionalColdReadRole: 'research-critic',
    mandatoryGatesPreserved: ['review-gate', 'claim-gate', 'publish-authorization'],
    purpose: 'Optional manuscript cold-read paired with independent raw-evidence audit; neither substitutes for the other.',
  },
});

// Author-side memory, summaries, logs, and internal workflow records that a
// blind/cold manuscript reader must NEVER receive.
const FORBIDDEN_COLD_READ_PATTERNS = [
  /^\.pi(?:\/|$)/i,
  /(?:^|\/)REVIEWER_MEMORY\.md$/i,
  /(?:^|\/)AUTO_REVIEW\.md$/i,
  /(?:^|\/)NARRATIVE_REPORT\.md$/i,
  /(?:^|\/)HANDOFF\.md$/i,
  /(?:^|\/)ledger\.jsonl$/i,
  /(?:^|\/)state\.json$/i,
  /(?:^|\/)review-stage(?:\/|$)/i,
  /(?:^|\/)packets(?:\/|$)/i,
  /(?:^|\/)refine-logs(?:\/|$)/i,
  /(?:^|\/)idea-stage(?:\/|$)/i,
  /(?:^|\/)author[-_]?(?:summary|memory|notes?|brief)(?:\.[^/]+)?$/i,
];

const FORBIDDEN_COLD_READ_FIELDS = [
  'authorSummary',
  'authorMemory',
  'authorNotes',
  'ledger',
  'stateSnapshot',
  'reviewerMemory',
  'otherProjectFiles',
  'externalMaterials',
  'crossProjectPaths',
];

function canonicalCwd(cwd) {
  if (typeof cwd !== 'string' || !cwd.trim()) throw new Error('project cwd is required');
  return fs.realpathSync(cwd);
}

function normalizeRelativePath(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  return raw.trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

function isForbiddenColdReadPath(relPath) {
  return FORBIDDEN_COLD_READ_PATTERNS.some(re => re.test(relPath));
}

function resolveProjectLocalFile(canonical, rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    return { ok: false, reason: 'empty_path', path: String(rawPath ?? '') };
  }
  const trimmed = rawPath.trim();
  if (path.isAbsolute(trimmed) || path.win32.isAbsolute(trimmed)) {
    return { ok: false, reason: 'outside_project_absolute_path', path: trimmed };
  }
  const normalized = normalizeRelativePath(trimmed);
  if (!normalized || normalized.split('/').includes('..')) {
    return { ok: false, reason: 'outside_project_traversal', path: trimmed };
  }
  const inspected = inspectEvidenceFile(canonical, normalized);
  if (inspected.status !== 'verified') {
    return { ok: false, reason: inspected.reason ?? inspected.status ?? 'file_unreadable', path: normalized };
  }
  return { ok: true, path: normalized, sha256: inspected.sha256, sizeBytes: inspected.bytes };
}

/**
 * Map a high-stakes trigger onto existing review roles, evaluate high-cost
 * budget / non-repeatable criteria, and reuse an already verified matching
 * review when materials + question + charterHash match.
 */
export function planReviewTrigger(cwd, state, input = {}, options = {}) {
  const canonical = canonicalCwd(cwd);
  const triggerType = input.triggerType;
  if (!REVIEW_TRIGGER_TYPES.includes(triggerType)) {
    throw new Error(`triggerType must be one of ${REVIEW_TRIGGER_TYPES.join(', ')}`);
  }
  const mapping = TRIGGER_ROLE_MAP[triggerType];
  const charterHash = state?.charter ? sha256(state.charter) : null;
  const question = typeof input.question === 'string' && input.question.trim()
    ? input.question.trim()
    : mapping.purpose;

  // High-cost judgment uses project budget and non-repeatable opportunities.
  let triggered = true;
  const triggerReasons = [];
  if (triggerType === 'high_cost_experiment_launch') {
    const budget = Number(input.projectBudget ?? state?.charter?.budget ?? 0);
    const estimatedCost = Number(input.estimatedCost ?? 0);
    const thresholdRatio = Number.isFinite(Number(input.budgetThresholdRatio))
      ? Number(input.budgetThresholdRatio)
      : 0.25;
    const nonRepeatable = input.nonRepeatable === true;
    const remaining = input.remainingOpportunities !== undefined ? Number(input.remainingOpportunities) : null;
    const budgetRatio = budget > 0 ? estimatedCost / budget : null;

    if (budgetRatio !== null && budgetRatio >= thresholdRatio) {
      triggerReasons.push(`estimated cost (${estimatedCost}) consumes ${(budgetRatio * 100).toFixed(1)}% of project budget (${budget}), >= ${(thresholdRatio * 100).toFixed(0)}% threshold`);
    }
    if (nonRepeatable) {
      triggerReasons.push('experiment uses a non-repeatable or irreversible trial opportunity');
    }
    if (remaining !== null && Number.isFinite(remaining) && remaining <= 1) {
      triggerReasons.push(`remaining trial opportunities (${remaining}) <= 1`);
    }
    triggered = triggerReasons.length > 0;
  } else if (triggerType === 'core_conclusion_adopt_or_overturn') {
    triggerReasons.push('adopting or overturning a core scientific conclusion requires independent review');
  } else if (triggerType === 'full_manuscript_delivery') {
    triggerReasons.push('full manuscript delivery maps to optional cold-read + mandatory independent evidence audit');
  }

  // Compute deterministic materialsDigest + questionDigest bound to charterHash.
  let materialsDigest = typeof input.materialsDigest === 'string' && /^sha256:[a-f0-9]{64}$/.test(input.materialsDigest)
    ? input.materialsDigest
    : null;
  const verifiedMaterialFiles = [];
  if (!materialsDigest && Array.isArray(input.materialPaths) && input.materialPaths.length > 0) {
    const manifest = buildEvidenceManifest(canonical, input.materialPaths, { cwd: canonical, ...options });
    materialsDigest = manifest.manifestDigest;
    verifiedMaterialFiles.push(...manifest.entries.filter(e => e.status === 'verified').map(e => e.path));
  }
  const questionDigest = sha256Canonical({ triggerType, question });

  // Reuse an existing verified review ONLY when charterHash, role, materialsDigest,
  // and questionDigest all match and source remains valid.
  const existingReviews = Array.isArray(input.existingReviews) ? input.existingReviews : [];
  const reusedByRole = {};
  const missingRoles = [];
  for (const role of mapping.roles) {
    const match = materialsDigest
      ? existingReviews.find(r =>
          r && typeof r === 'object'
          && r.testReceipt !== true
          && r.sourceValid !== false
          && r.charterHash === charterHash
          && r.role === role
          && r.materialsDigest === materialsDigest
          && r.questionDigest === questionDigest
          && ['accepted', 'approved', 'support', 'passed'].includes(r.verdict),
        )
      : null;
    if (match) {
      reusedByRole[role] = {
        reviewId: match.reviewId ?? match.runId ?? 'existing-review',
        role,
        verdict: match.verdict,
        verifiedAt: match.verifiedAt ?? null,
      };
    } else {
      missingRoles.push(role);
    }
  }

  const reusedExistingReview = Object.keys(reusedByRole).length > 0 && missingRoles.length === 0;

  return {
    triggerType,
    triggered,
    triggerReasons,
    charterHash,
    roles: [...mapping.roles],
    addsPermanentRole: false,
    waivesExistingMandatoryGates: false,
    mandatoryGatesPreserved: [...mapping.mandatoryGatesPreserved],
    materialsDigest,
    questionDigest,
    verifiedMaterialFiles,
    reusedExistingReview,
    reusedByRole,
    rolesNeedingFreshReview: triggered ? missingRoles : [],
  };
}

/**
 * Build an optional manuscript cold-read packet (C2).
 *
 * - Strictly accepts only project-local manuscript artifacts + bounded reading
 *   objective; blocks author-side summaries/memory/logs and any file outside
 *   the current project.
 * - If host isolation is not cryptographically/structurally guaranteed by the
 *   host (`isolationProof.guaranteed !== true`), downgrades mode to
 *   `ordinary_reading` (`strictColdRead: false`).
 */
export function buildColdReadPacket(cwd, state, input = {}, options = {}) {
  const canonical = canonicalCwd(cwd);
  const targetObjective = typeof input.targetObjective === 'string' && input.targetObjective.trim()
    ? input.targetObjective.trim().slice(0, 1000)
    : (typeof state?.charter?.objective === 'string' ? state.charter.objective.slice(0, 1000) : 'Evaluate manuscript clarity, claims, and stated scope.');

  const blockedMaterials = [];
  const boundaryViolations = [];

  // Block any attempt to inject author-side summaries, memory, or cross-project fields.
  for (const forbiddenField of FORBIDDEN_COLD_READ_FIELDS) {
    if (input[forbiddenField] !== undefined && input[forbiddenField] !== null) {
      const nonEmpty = Array.isArray(input[forbiddenField])
        ? input[forbiddenField].length > 0
        : typeof input[forbiddenField] === 'string'
          ? input[forbiddenField].trim().length > 0
          : true;
      if (nonEmpty) {
        boundaryViolations.push(`forbidden_cold_read_field:${forbiddenField}`);
        blockedMaterials.push({ source: forbiddenField, reason: 'author_memory_or_cross_project_prohibited' });
      }
    }
  }

  const requestedPaths = Array.isArray(input.manuscriptPaths)
    ? input.manuscriptPaths
    : (typeof input.manuscriptPath === 'string' ? [input.manuscriptPath] : []);

  if (requestedPaths.length === 0) {
    return {
      status: 'blocked',
      allowed: false,
      readingMode: 'blocked',
      strictColdRead: false,
      isolationVerified: false,
      blockedMaterials,
      boundaryViolations: [...boundaryViolations, 'manuscript_path_required'],
      diagnostics: ['Cold-read packet requires at least one project-local manuscript artifact path.'],
      authorMemoryInjected: false,
      coldReadCannotReplaceEvidenceAudit: true,
    };
  }

  const allowedFiles = [];
  for (const rawPath of requestedPaths) {
    const normalized = normalizeRelativePath(rawPath);
    if (normalized && isForbiddenColdReadPath(normalized)) {
      boundaryViolations.push(`forbidden_author_artifact:${normalized}`);
      blockedMaterials.push({ path: normalized, reason: 'author_memory_or_summary_prohibited_in_cold_read' });
      continue;
    }
    const resolved = resolveProjectLocalFile(canonical, rawPath);
    if (!resolved.ok) {
      boundaryViolations.push(`rejected_path:${rawPath}:${resolved.reason}`);
      blockedMaterials.push({ path: String(rawPath), reason: resolved.reason });
      continue;
    }
    if (isForbiddenColdReadPath(resolved.path)) {
      boundaryViolations.push(`forbidden_author_artifact:${resolved.path}`);
      blockedMaterials.push({ path: resolved.path, reason: 'author_memory_or_summary_prohibited_in_cold_read' });
      continue;
    }
    allowedFiles.push({
      path: resolved.path,
      sha256: resolved.sha256,
      sizeBytes: resolved.sizeBytes,
    });
  }

  if (boundaryViolations.length > 0 || allowedFiles.length === 0) {
    return {
      status: 'blocked',
      allowed: false,
      readingMode: 'blocked',
      strictColdRead: false,
      isolationVerified: false,
      allowedFiles: [],
      blockedMaterials,
      boundaryViolations,
      diagnostics: [
        'Cold-read packet blocked: requested materials include author-side summaries/memory or files outside the current project.',
      ],
      authorMemoryInjected: false,
      crossProjectBlocked: true,
      coldReadCannotReplaceEvidenceAudit: true,
    };
  }

  // Evaluate host isolation ONLY from a cryptographically signed host receipt.
  // Never trust bare agent/tool-supplied `isolationProof` parameters!
  const charterHash = state?.charter ? sha256(state.charter) : null;
  const receiptId = typeof input.isolationReceiptId === 'string' && input.isolationReceiptId.trim()
    ? input.isolationReceiptId.trim()
    : null;
  let isolationVerified = false;
  let downgradeReason = null;
  let verifiedIsolationReceipt = null;

  if (receiptId) {
    if (!charterHash) {
      downgradeReason = 'missing_charter_hash_for_isolation_verification';
    } else {
      const check = readHostColdReadIsolationReceipt(canonical, charterHash, receiptId, options);
      if (check.ok && check.receipt) {
        isolationVerified = true;
        verifiedIsolationReceipt = check.receipt;
      } else {
        downgradeReason = check.reason ?? 'host_isolation_receipt_invalid';
      }
    }
  } else if (input.isolationProof !== undefined && input.isolationProof !== null) {
    downgradeReason = 'unverified_agent_isolation_proof_rejected';
  } else {
    downgradeReason = 'host_isolation_receipt_missing';
  }

  const readingMode = isolationVerified ? 'strict_cold_read' : 'ordinary_reading';

  return {
    status: 'ready',
    allowed: true,
    role: 'research-critic',
    readingMode,
    strictColdRead: isolationVerified,
    isolationVerified,
    isolationReceiptId: verifiedIsolationReceipt?.receiptId ?? null,
    isolationKeyId: verifiedIsolationReceipt?.keyId ?? null,
    downgradeReason,
    targetObjective,
    manuscriptFiles: allowedFiles,
    materialsDigest: sha256Canonical(allowedFiles),
    authorMemoryInjected: false,
    crossProjectBlocked: true,
    blockedMaterials: [],
    boundaryViolations: [],
    coldReadCannotReplaceEvidenceAudit: true,
    instructions: isolationVerified
      ? 'Strict cold-read: read ONLY the listed manuscript files and extract the claims, evidence boundaries, and limitations as understood purely from the manuscript.'
      : 'Ordinary reading (host isolation unverified — NOT a strict cold-read): read the listed manuscript files and report understood claims, clearly noting that strict cold-read isolation was not guaranteed.',
  };
}

/**
 * Build an independent raw-evidence audit packet for `evidence-auditor` to
 * check whether the manuscript reader's understood claims stay within the scope
 * supported by live-verified raw project data.
 */
export function buildEvidenceAuditPacket(cwd, state, input = {}, options = {}) {
  const canonical = canonicalCwd(cwd);
  const rawPaths = Array.isArray(input.rawEvidencePaths) ? input.rawEvidencePaths : [];
  if (rawPaths.length === 0) {
    throw new Error('evidence audit packet requires at least one project-local rawEvidencePaths entry');
  }
  const readerUnderstanding = Array.isArray(input.readerUnderstanding)
    ? input.readerUnderstanding.filter(v => typeof v === 'string' && v.trim()).map(v => v.trim())
    : (typeof input.readerUnderstanding === 'string' && input.readerUnderstanding.trim()
        ? [input.readerUnderstanding.trim()]
        : []);
  if (readerUnderstanding.length === 0) {
    throw new Error('evidence audit packet requires readerUnderstanding extracted from manuscript reading');
  }

  const evidenceManifest = buildEvidenceManifest(canonical, rawPaths, { cwd: canonical, ...options });
  const verifiedEntries = evidenceManifest.entries.filter(e => e.status === 'verified');
  if (verifiedEntries.length === 0) {
    throw new Error('evidence audit packet has no verified project-local raw evidence files');
  }

  return {
    status: 'ready',
    role: 'evidence-auditor',
    charterHash: state?.charter ? sha256(state.charter) : null,
    evidenceManifestDigest: evidenceManifest.manifestDigest,
    rawEvidenceFiles: verifiedEntries.map(f => ({
      path: f.path,
      sha256: f.sha256,
      sizeBytes: f.bytes,
    })),
    readerUnderstanding,
    evidenceAuditCannotReplaceColdRead: true,
    instructions: 'Inspect the raw evidence files directly and verify whether every claim in readerUnderstanding is supported within the true experimental scope and limitations.',
  };
}

/**
 * Evaluate the pair of manuscript cold-read + independent raw-evidence audit.
 * Neither pass can substitute for the other; ordinary_reading is never upgraded
 * to strict_cold_read.
 */
export function evaluateDeliveryReview(input = {}, options = {}) {
  const requireColdRead = input.requireColdRead !== false;
  const coldRead = input.coldReadReport && typeof input.coldReadReport === 'object' ? input.coldReadReport : null;
  const audit = input.evidenceAuditReport && typeof input.evidenceAuditReport === 'object' ? input.evidenceAuditReport : null;

  const missing = [];
  const diagnostics = [];

  const coldReadValid = !!(
    coldRead
    && coldRead.status !== 'blocked'
    && (
      (Array.isArray(coldRead.readerUnderstanding) && coldRead.readerUnderstanding.length > 0)
      || (typeof coldRead.readerUnderstanding === 'string' && coldRead.readerUnderstanding.trim().length > 0)
    )
  );
  if (requireColdRead && !coldReadValid) {
    missing.push('cold_read');
    diagnostics.push('Manuscript reading report is missing or incomplete; evidence audit cannot substitute for manuscript reading.');
  }

  const auditValid = !!(
    audit
    && audit.role === 'evidence-auditor'
    && typeof audit.evidenceManifestDigest === 'string'
    && /^sha256:[a-f0-9]{64}$/.test(audit.evidenceManifestDigest)
    && typeof audit.evidenceSupportsReaderUnderstanding === 'boolean'
  );
  if (!auditValid) {
    missing.push('evidence_audit');
    diagnostics.push('Independent evidence-auditor raw-data report is missing or incomplete; manuscript cold-read cannot substitute for raw evidence auditing.');
  }

  // Distinct runs required when both exist.
  if (coldReadValid && auditValid && coldRead.runId && audit.runId && coldRead.runId === audit.runId) {
    diagnostics.push('Cold-read and evidence-audit share the same runId; they must be independent passes.');
  }

  let scopeMismatch = false;
  if (auditValid) {
    const overstated = Array.isArray(audit.overstatedClaims) ? audit.overstatedClaims.filter(Boolean) : [];
    if (audit.evidenceSupportsReaderUnderstanding !== true || overstated.length > 0) {
      scopeMismatch = true;
      diagnostics.push(`Raw evidence does not support full reader understanding (${overstated.length} overstated claim(s)).`);
    }
  }

  let readingMode = 'none';
  let isolationVerified = false;
  let isolationDowngradeReason = null;
  if (coldReadValid) {
    const claimedStrict = coldRead.strictColdRead === true && coldRead.readingMode === 'strict_cold_read';
    const receiptId = typeof coldRead.isolationReceiptId === 'string' && coldRead.isolationReceiptId.trim()
      ? coldRead.isolationReceiptId.trim()
      : (typeof input.isolationReceiptId === 'string' && input.isolationReceiptId.trim() ? input.isolationReceiptId.trim() : null);
    if (claimedStrict) {
      const targetCwd = typeof options.cwd === 'string' && options.cwd.trim() ? canonicalCwd(options.cwd) : null;
      const targetCharterHash = typeof options.charterHash === 'string' && /^sha256:[a-f0-9]{64}$/.test(options.charterHash)
        ? options.charterHash
        : null;
      if (!receiptId || !targetCwd || !targetCharterHash) {
        readingMode = 'ordinary_reading';
        isolationDowngradeReason = !receiptId ? 'host_isolation_receipt_missing' : 'host_isolation_scope_missing';
      } else {
        const check = readHostColdReadIsolationReceipt(targetCwd, targetCharterHash, receiptId, options);
        if (check.ok) {
          readingMode = 'strict_cold_read';
          isolationVerified = true;
        } else {
          readingMode = 'ordinary_reading';
          isolationDowngradeReason = check.reason ?? 'host_isolation_receipt_invalid';
        }
      }
    } else {
      readingMode = 'ordinary_reading';
      isolationDowngradeReason = coldRead.downgradeReason ?? 'ordinary_reading_reported';
    }
  }

  const ready = missing.length === 0 && diagnostics.length === 0 && !scopeMismatch;

  return {
    ready,
    readingMode,
    strictColdRead: readingMode === 'strict_cold_read',
    isolationVerified,
    isolationDowngradeReason,
    coldReadComplete: coldReadValid,
    evidenceAuditComplete: auditValid,
    scopeMismatch,
    missing,
    diagnostics,
    coldReadCannotReplaceEvidenceAudit: true,
    evidenceAuditCannotReplaceColdRead: true,
  };
}
