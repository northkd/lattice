import path from 'node:path';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { freezeReviewInputBundle, reviewTextAllowed, verifyReviewInputBundle } from './reviewer.mjs';
import { sha256Bytes } from './canonical-json.mjs';
import { inspectEvidenceFile, normalizeEvidencePath } from './evidence-manifest.mjs';
import {
  createClaimExecutionAttestationHooks,
  createStage3AttestationHooks,
  registerRpcAttestationBinding,
} from './review-attestation-bridge.mjs';

const WORKFLOWS_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'workflows');
export const STAGE3_WORKFLOW_PATH = path.join(WORKFLOWS_DIR, 'stage3-review.js');
export const AUTO_RESEARCH_WORKFLOW_PATH = path.join(WORKFLOWS_DIR, 'auto-research.js');
export const HOST_RECEIPT_SERVICE_KEY = Symbol.for('pi-research-host-receipt-service.v1');

const DISALLOWED_BINDING_SOURCES = new Set(['tool-param', 'user-input', 'external-http', 'workflow-arg']);
const MAX_INLINE_MATERIAL_BUNDLE_BYTES = 16 * 1024;

// Mirror the deployed 0.79.2 transport contract without importing a global npm package.
function fitsArgs(value, depth = 0) {
  if (depth > 8) return false;
  if (depth === 0 && Buffer.byteLength(JSON.stringify(value)) > MAX_INLINE_MATERIAL_BUNDLE_BYTES) return false;
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'string') return value.trim().length > 0;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.length <= 64 && value.every(x => fitsArgs(x, depth + 1));
  return typeof value === 'object' && Object.keys(value).length <= 16
    && Object.entries(value).every(([k, v]) => k.trim() && fitsArgs(v, depth + 1));
}

function fitReviewArgs(base, bundle) {
  if (!bundle) return fitsArgs(base) ? base : null;
  for (const limit of [MAX_INLINE_MATERIAL_BUNDLE_BYTES, 0]) {
    const materialBundle = prepareWorkflowMaterialBundleArg(bundle, limit);
    if (!materialBundle?.materials.length) return null;
    const args = { ...base, materialsDigest: materialBundle.materialsDigest, materialBundle };
    if (fitsArgs(args)) return args;
  }
  return null;
}

function bundleProblem(cwd, bundle, requireLiveMatch) {
  if (bundle == null) return null;
  const check = verifyReviewInputBundle(cwd, bundle, { requireLiveMatch });
  if (!check.ok) return check.reason ?? 'invalid_review_bundle';
  if (bundle.materialsDigest !== check.materialsDigest || bundle.cwd !== fs.realpathSync(cwd)
      || bundle.materials.some(m => typeof m.snapshotPath !== 'string' || !path.isAbsolute(m.snapshotPath)
        || path.resolve(m.snapshotPath) !== m.snapshotPath || (typeof m.content === 'string' && sha256Bytes(m.content) !== m.sha256))) {
    return 'review_bundle_materials_digest_mismatch';
  }
  return null;
}

function blockedArgs(identity, reason = 'workflow_args_outside_transport_limits') {
  return { ...identity, status: 'blocked', reason, computeSkipped: true, launched: false, accepted: false, result: null };
}

export const MISSING_TRUSTED_HOST_CAPABILITIES = Object.freeze([
  'host_owned_workflow_run_manager_or_in_process_trusted_host_binding',
  'independent_host_child_prompt_and_message_end_witness',
  'cross_process_host_attested_receipt_issuance_without_agent_key_access',
]);

let activeHostReceiptBinding = null;

/**
 * Validate that an object implements the trusted host Ed25519 receipt service
 * contract. Prevents plain JSON payloads or partial stubs from masquerading as
 * a trusted host receipt issuer.
 */
export function isValidTrustedReceiptService(candidate) {
  if (!candidate || typeof candidate !== 'object') return false;
  if (typeof candidate.recordReviewInputDelivery !== 'function') return false;
  if (typeof candidate.recordReviewRoundReceipt !== 'function') return false;
  if (typeof candidate.recordReviewRunTermination !== 'function') return false;
  if (typeof candidate.recordExecutionReceipt !== 'function') return false;
  if (typeof candidate.keyId !== 'string' || !candidate.keyId.startsWith('ed25519:')) return false;
  if (typeof candidate.directory !== 'string' || !path.isAbsolute(candidate.directory)) return false;
  return true;
}

/**
 * Controllable in-process trusted host runtime integration point.
 *
 * A trusted host process embedding Pi (never an agent tool call, user prompt,
 * or HTTP caller) binds its Ed25519 receipt service here so `research_loop`
 * tool actions (`run`, `stage3-review`, `claim-provenance`) can attach real
 * host attestation hooks to `pi-subagents` RPC runs without copying private
 * keys into agent code or exposing an arbitrary signing API.
 */
export function bindTrustedHostReceiptService(service, options = {}) {
  if (!isValidTrustedReceiptService(service)) {
    throw new Error('invalid-trusted-host-receipt-service');
  }
  const source = typeof options.source === 'string' && options.source.trim()
    ? options.source.trim()
    : 'trusted-host-runtime';
  if (DISALLOWED_BINDING_SOURCES.has(source)) {
    throw new Error(`disallowed-host-receipt-binding-source:${source}`);
  }
  const binding = { service, source, boundAt: new Date().toISOString() };
  activeHostReceiptBinding = binding;
  globalThis[HOST_RECEIPT_SERVICE_KEY] = service;
  return {
    source,
    keyId: service.keyId,
    directory: service.directory,
    unbind() {
      if (activeHostReceiptBinding === binding) {
        activeHostReceiptBinding = null;
      }
      if (globalThis[HOST_RECEIPT_SERVICE_KEY] === service) {
        delete globalThis[HOST_RECEIPT_SERVICE_KEY];
      }
    },
  };
}

function resolveTrustedReceiptBinding(explicit) {
  if (isValidTrustedReceiptService(explicit)) {
    return { service: explicit, source: 'explicit-trusted-host-runtime' };
  }
  if (activeHostReceiptBinding && isValidTrustedReceiptService(activeHostReceiptBinding.service)) {
    return { service: activeHostReceiptBinding.service, source: activeHostReceiptBinding.source };
  }
  const hostBound = globalThis[HOST_RECEIPT_SERVICE_KEY];
  if (isValidTrustedReceiptService(hostBound)) {
    return { service: hostBound, source: 'global-host-runtime-binding' };
  }
  return null;
}

/**
 * Report whether an in-process trusted host attestation channel is available.
 * Never fabricates trust across separate OS processes or from local tokens.
 */
export function inspectHostAttestationChannel({ receiptService } = {}) {
  const binding = resolveTrustedReceiptBinding(receiptService);
  if (binding) {
    return {
      available: true,
      mode: 'host_attested',
      channel: 'in_process_trusted_host_receipt_service',
      source: binding.source,
      keyId: binding.service.keyId,
      missingCapabilities: [],
    };
  }
  return {
    available: false,
    mode: 'unattested_no_trusted_host_channel',
    channel: null,
    source: null,
    keyId: null,
    reason: 'trusted_host_attestation_channel_unavailable',
    missingCapabilities: [...MISSING_TRUSTED_HOST_CAPABILITIES],
    note: 'No trusted host receipt channel is attached to this Pi runtime. Agent sessions cannot read the host Ed25519 private key or request arbitrary signatures; mandatory acceptance tasks fail closed before spawning children.',
  };
}

/**
 * Keep `materialBundle` within pi-subagents plain-JSON `args` size bounds.
 * When inline snapshot contents exceed `maxInlineTotalBytes`, strip inline
 * `content` consistently from both the workflow args and the attestation hook
 * bundle while preserving immutable `snapshotPath`, `sha256`, `bytes`, and
 * `materialsDigest`.
 */
export function prepareWorkflowMaterialBundleArg(frozenBundle, maxInlineTotalBytes = MAX_INLINE_MATERIAL_BUNDLE_BYTES) {
  if (!frozenBundle || typeof frozenBundle !== 'object' || !Array.isArray(frozenBundle.materials)) {
    return null;
  }
  const compactMaterials = frozenBundle.materials.map(item => ({
    path: item.path,
    role: item.role ?? 'artifact',
    sha256: item.sha256,
    bytes: item.bytes,
    ...(typeof item.snapshotPath === 'string' && item.snapshotPath ? { snapshotPath: item.snapshotPath } : {}),
    ...(typeof item.snapshotFile === 'string' && item.snapshotFile ? { snapshotFile: item.snapshotFile } : {}),
    ...(typeof item.content === 'string' ? { content: item.content } : {}),
  }));
  const withInline = {
    schema: frozenBundle.schema,
    version: frozenBundle.version ?? 1,
    ...(typeof frozenBundle.bundleId === 'string' ? { bundleId: frozenBundle.bundleId } : {}),
    materialsDigest: frozenBundle.materialsDigest,
    ...(typeof frozenBundle.snapshotDir === 'string' ? { snapshotDir: frozenBundle.snapshotDir } : {}),
    materials: compactMaterials,
  };
  if (Buffer.byteLength(JSON.stringify(withInline), 'utf8') <= maxInlineTotalBytes) {
    return withInline;
  }
  return {
    ...withInline,
    materials: compactMaterials.map(({ content: _omitted, ...meta }) => meta),
  };
}

/**
 * Dispatch through the native workflow host; a saved research quota is not a
 * prerequisite. When `attestation` hooks are supplied by a trusted caller,
 * registers a one-shot in-process host binding on
 * `Symbol.for("pi-research-attestation-rpc.v1")` (never on the wire payload).
 */
export function spawnResearchWorkflow({ pi, ctx, cwd, params, attestation, beforeSpawn }) {
  const parentSessionId = ctx?.sessionManager?.getSessionId?.();
  if (!ctx?.cwd || fs.realpathSync(ctx.cwd) !== fs.realpathSync(cwd) || typeof parentSessionId !== 'string' || !parentSessionId) throw new Error('research-workflow-scope-mismatch');
  if (!pi.events?.on || !pi.events?.emit) throw new Error('research-workflow-rpc-unavailable');
  const requestId = `research-workflow-${randomUUID()}`;
  return new Promise((resolve, reject) => {
    const reply = `subagents:rpc:v1:reply:${requestId}`;
    let binding, off, timer, attempted = false;
    const cleanup = () => {
      clearTimeout(timer);
      try { off?.(); } finally { binding?.unregister(); }
    };
    const receive = value => {
      if (!attempted || value?.requestId !== requestId) return;
      cleanup();
      if (value.success) {
        if (binding && !binding.wasClaimed()) {
          reject(new Error('research-attestation-bridge-unavailable'));
          return;
        }
        resolve(value.data);
      } else {
        reject(new Error('research-workflow-rpc-failed', { cause: value.error }));
      }
    };
    try {
      if (attestation) binding = registerRpcAttestationBinding({ requestId, method: 'spawn', cwd, parentSessionId, hooks: attestation });
      off = pi.events.on(reply, receive);
      timer = setTimeout(() => { cleanup(); reject(Object.assign(new Error('research-workflow-rpc-unconfirmed'), { requestId })); }, 30_000);
      timer.unref?.();
      beforeSpawn?.();
      // Finish local preparation before claiming. From here on the remote
      // outcome may be unknown; never release or retry an attempted launch.
      attestation?.claimLaunch?.({ requestId, parentSessionId });
      attempted = true;
      pi.events.emit('subagents:rpc:v1:request', { version: 1, requestId, method: 'spawn', params, source: { extension: 'research-loop' } });
    } catch (error) {
      cleanup();
      reject(attempted ? Object.assign(new Error(error?.message ?? 'research-workflow-rpc-unconfirmed', { cause: error }), { requestId }) : error);
    }
  });
}

/**
 * Launch standalone Stage 3 review (`workflows/stage3-review.js`) with an
 * immutable frozen material bundle and host attestation binding.
 *
 * Mandatory acceptance is default-on: when no trusted host receipt channel is
 * bound (or no immutable review materials are provided), fails closed BEFORE
 * spawning children unless the caller explicitly requests candidate-only mode
 * (`allowUnattestedCandidate: true`).
 */
export async function launchStage3Review({
  pi,
  ctx,
  cwd,
  charterHash,
  runId = `stage3-${randomUUID().slice(0, 12)}`,
  stageDir = 'review-stage',
  task,
  materialPaths,
  materialBundle,
  maxRounds = 4,
  focus,
  reviewerModel,
  requireLiveMatch = true,
  allowUnattestedCandidate = false,
  receiptService,
}) {
  const hostAttestation = inspectHostAttestationChannel({ receiptService });
  const trustedBinding = resolveTrustedReceiptBinding(receiptService);
  const trustedReceipts = trustedBinding?.service ?? null;

  if (!trustedReceipts && allowUnattestedCandidate !== true) {
    return {
      launched: false,
      status: 'blocked',
      accepted: false,
      candidateOnly: false,
      computeSkipped: true,
      runId,
      stageDir,
      reason: 'trusted_host_attestation_channel_unavailable',
      attestationMode: 'blocked_no_trusted_host_channel',
      hostAttestation,
      missingCapabilities: hostAttestation.missingCapabilities,
      materialBundle: null,
      attestation: null,
      result: null,
    };
  }

  const hasMaterialInput = Boolean(materialBundle) || (Array.isArray(materialPaths) && materialPaths.length > 0);
  if (!hasMaterialInput && allowUnattestedCandidate !== true) {
    return {
      launched: false,
      status: 'blocked',
      accepted: false,
      candidateOnly: false,
      computeSkipped: true,
      runId,
      stageDir,
      reason: 'immutable_review_materials_required',
      attestationMode: trustedReceipts ? 'blocked_missing_immutable_materials' : 'blocked_no_trusted_host_channel',
      hostAttestation,
      missingCapabilities: trustedReceipts ? [] : hostAttestation.missingCapabilities,
      materialBundle: null,
      attestation: null,
      result: null,
    };
  }

  const rawFrozenBundle = materialBundle
    ?? (Array.isArray(materialPaths) && materialPaths.length > 0
      ? freezeReviewInputBundle(cwd, materialPaths)
      : null);
  const problem = bundleProblem(cwd, rawFrozenBundle, requireLiveMatch);
  if (problem) return blockedArgs({ runId, stageDir }, problem);
  const workflowArgs = fitReviewArgs({ task, runId, stageDir, maxRounds,
    ...(focus ? { focus } : {}), ...(reviewerModel ? { reviewerModel } : {}) }, rawFrozenBundle);
  if (!workflowArgs) return blockedArgs({ runId, stageDir });
  const frozenBundle = workflowArgs.materialBundle ?? null;
  if (rawFrozenBundle?.materials.some(m => !reviewTextAllowed(m.content))) {
    return blockedArgs({ runId, stageDir }, 'review_material_withheld');
  }
  if (trustedReceipts && frozenBundle && !trustedReceipts.reviewAuthors?.({ cwd: fs.realpathSync(cwd), charterHash, runId, materialsDigest: frozenBundle.materialsDigest })) {
    return blockedArgs({ runId, stageDir }, 'verified_review_authors_required');
  }
  const attestation = trustedReceipts && frozenBundle
    ? createStage3AttestationHooks({
        cwd,
        charterHash,
        runId,
        stageDir,
        workflowMode: 'standalone',
        authorizedMaterials: rawFrozenBundle.materials,
        maxRounds,
        materialBundle: frozenBundle,
        requireLiveMatch,
        receiptService: trustedReceipts,
      })
    : null;
  const rpcResult = await spawnResearchWorkflow({
    pi,
    ctx,
    cwd,
    params: { workflow: STAGE3_WORKFLOW_PATH, args: workflowArgs, cwd, async: true },
    attestation,
  });
  const candidateOnly = !attestation;
  return {
    launched: true,
    accepted: false,
    candidateOnly,
    computeSkipped: false,
    attestationMode: attestation ? 'host_attested' : 'unattested_candidate_only',
    hostAttestation,
    runId,
    stageDir,
    materialBundle: frozenBundle,
    attestation,
    result: rpcResult,
  };
}

/**
 * Launch end-to-end `workflows/auto-research.js` with optional frozen Stage 3
 * review materials and host attestation hooks bound to real execution points.
 *
 * When `stopAfter === 'review'` (default), mandatory Stage 3 host attestation
 * fails closed BEFORE spawning Stage 1/2/3 children unless `allowUnattestedCandidate: true`
 * is explicitly passed, avoiding wasted compute on unattestable review runs.
 */
export async function launchAutoResearch({
  beforeSpawn,
  pi,
  ctx,
  cwd,
  charterHash,
  runId = `auto-${randomUUID().slice(0, 12)}`,
  stageDir = 'review-stage',
  runArgs,
  materialPaths,
  materialBundle,
  requireLiveMatch = true,
  allowUnattestedCandidate = false,
  receiptService,
}) {
  const stopAfter = ['plan', 'experiment', 'review'].includes(runArgs?.stopAfter) ? runArgs.stopAfter : 'review';
  const needsStage3 = stopAfter === 'review';
  const hostAttestation = inspectHostAttestationChannel({ receiptService });
  const trustedBinding = resolveTrustedReceiptBinding(receiptService);
  const trustedReceipts = trustedBinding?.service ?? null;

  if (needsStage3 && !trustedReceipts && allowUnattestedCandidate !== true) {
    return {
      launched: false,
      status: 'blocked',
      accepted: false,
      candidateOnly: false,
      computeSkipped: true,
      runId,
      stageDir,
      reason: 'trusted_host_attestation_channel_unavailable',
      attestationMode: 'blocked_no_trusted_host_channel',
      hostAttestation,
      missingCapabilities: hostAttestation.missingCapabilities,
      materialBundle: null,
      attestation: null,
      runArgs: { ...runArgs, runId, stopAfter },
      result: null,
    };
  }

  const hasMaterialInput = Boolean(materialBundle) || (Array.isArray(materialPaths) && materialPaths.length > 0);
  if (needsStage3 && !hasMaterialInput && allowUnattestedCandidate !== true) {
    return {
      launched: false,
      status: 'blocked',
      accepted: false,
      candidateOnly: false,
      computeSkipped: true,
      runId,
      stageDir,
      reason: 'immutable_review_materials_required',
      attestationMode: trustedReceipts ? 'blocked_missing_immutable_materials' : 'blocked_no_trusted_host_channel',
      hostAttestation,
      missingCapabilities: trustedReceipts ? [] : hostAttestation.missingCapabilities,
      materialBundle: null,
      attestation: null,
      runArgs: { ...runArgs, runId, stopAfter },
      result: null,
    };
  }

  const rawFrozenBundle = materialBundle
    ?? (Array.isArray(materialPaths) && materialPaths.length > 0
      ? freezeReviewInputBundle(cwd, materialPaths)
      : null);
  const enforceLive = needsStage3 && trustedReceipts ? true : requireLiveMatch;
  const problem = bundleProblem(cwd, rawFrozenBundle, enforceLive);
  if (problem) return blockedArgs({ runId, stageDir }, problem);
  const maxRounds = Math.min(Math.max(Number(runArgs?.maxRounds) || 4, 1), 4);
  const outputs = runArgs?.stage2OutputPaths;
  if (needsStage3 && trustedReceipts && rawFrozenBundle) {
    if (!Array.isArray(outputs) || !outputs.length || outputs.length > 64 || new Set(outputs).size !== outputs.length
        || !runArgs?.taskDir || typeof trustedReceipts.recordReviewAuthors !== 'function') {
      return blockedArgs({ runId, stageDir }, 'stage2_output_declaration_required');
    }
    const root = fs.realpathSync(cwd);
    const dir = path.resolve(root, runArgs.taskDir);
    if (!dir.startsWith(root + path.sep) || outputs.some(p => p !== normalizeEvidencePath(p)
        || !path.resolve(root, p).startsWith(dir + path.sep) || inspectEvidenceFile(root, p).status !== 'missing')) {
      return blockedArgs({ runId, stageDir }, 'stage2_output_not_new_or_outside_task');
    }
  }
  const maxExplorers = Math.min(6, Math.max(1, Math.trunc(Number(runArgs?.maxExplorers) || 1)));
  const mergedArgs = fitReviewArgs({ ...runArgs, maxExplorers, runId, stageDir, maxRounds, stopAfter }, rawFrozenBundle);
  if (!mergedArgs) return blockedArgs({ runId, stageDir });
  const frozenBundle = mergedArgs.materialBundle ?? null;
  if (rawFrozenBundle?.materials.some(m => !reviewTextAllowed(m.content))) {
    return blockedArgs({ runId, stageDir }, 'review_material_withheld');
  }
  if (needsStage3 && trustedReceipts && frozenBundle && !trustedReceipts.reviewAuthors?.({ cwd: fs.realpathSync(cwd), charterHash, runId, initial: true, materialsDigest: frozenBundle.materialsDigest })) {
    return blockedArgs({ runId, stageDir }, 'verified_initial_authors_required');
  }
  if (needsStage3 && trustedReceipts && frozenBundle && typeof trustedReceipts.lookupStage2Execution !== 'function') {
    return blockedArgs({ runId, stageDir }, 'stage2_execution_witness_unavailable');
  }
  const attestation = needsStage3 && trustedReceipts && frozenBundle && typeof charterHash === 'string'
    ? createStage3AttestationHooks({
        cwd,
        charterHash,
        runId,
        stageDir,
        workflowMode: 'auto-research',
        stage2OutputPaths: outputs,
        expectedExplorers: maxExplorers,
        authorizedMaterials: rawFrozenBundle.materials,
        maxRounds,
        materialBundle: frozenBundle,
        requireLiveMatch: enforceLive,
        receiptService: trustedReceipts,
      })
    : null;
  const rpcResult = await spawnResearchWorkflow({
    pi,
    beforeSpawn,
    ctx,
    cwd,
    params: { workflow: AUTO_RESEARCH_WORKFLOW_PATH, args: mergedArgs, cwd, async: true },
    attestation,
  });
  const candidateOnly = needsStage3 && !attestation;
  const reviewMode = attestation ? 'host_attested' : 'unattested_candidate_only';
  return {
    launched: true,
    accepted: false,
    candidateOnly,
    computeSkipped: false,
    attestationMode: needsStage3 ? reviewMode : 'stage3_not_run',
    hostAttestation,
    runId,
    stageDir,
    materialBundle: frozenBundle,
    attestation,
    runArgs: mergedArgs,
    result: rpcResult,
  };
}

// pi-subagents 0.79.2 requires runs.run children to omit `async` so the workflow
// awaits the settled child result instead of receiving an unfinished launch receipt.
export const CLAIM_PROVENANCE_SCRIPT = [
  'const key = String(args?.childKey ?? "claim-worker");',
  'const child = await runs.run(key, {',
  '  agent: String(args.agent),',
  '  context: "fresh",',
  '  ...(args?.model ? { model: String(args.model) } : {}),',
  '  ...(args?.outputSchema ? { outputSchema: args.outputSchema } : {}),',
  '  task: String(args.task),',
  '});',
  'return { key, runId: child?.runId ?? null, ok: child?.ok === true, executionReceipt: child?.executionReceipt ?? null };',
].join('\n');

/**
 * Launch a claim provenance worker (`author`, `review`, `counterexample`, or
 * `objection_resolution`) through `pi-subagents` RPC with host execution
 * attestation bound to actual prompt delivery and `message_end`.
 *
 * Always fails closed before spawning when no trusted host receipt service is
 * bound, because an unattested provenance run cannot issue a verifiable receipt.
 */
export async function launchClaimProvenanceRun({
  pi,
  ctx,
  cwd,
  charterHash,
  claimId,
  claimRevision = 1,
  manifestDigest,
  kind,
  receiptId = `claim-${kind}-${randomUUID().slice(0, 12)}`,
  childKey = `claim-${kind}`,
  agent,
  task,
  model,
  outputSchema,
  reviewerId,
  scope,
  objectionId,
  targetReviewReceiptId,
  independentReviewReceiptId,
  receiptService,
}) {
  const hostAttestation = inspectHostAttestationChannel({ receiptService });
  const trustedBinding = resolveTrustedReceiptBinding(receiptService);
  const trustedReceipts = trustedBinding?.service ?? null;

  if (!trustedReceipts) {
    return {
      launched: false,
      status: 'blocked',
      accepted: false,
      candidateOnly: false,
      computeSkipped: true,
      receiptId,
      childKey,
      reason: 'trusted_host_attestation_channel_unavailable',
      attestationMode: 'blocked_no_trusted_host_channel',
      hostAttestation,
      missingCapabilities: hostAttestation.missingCapabilities,
      attestation: null,
      result: null,
    };
  }

  const attestation = createClaimExecutionAttestationHooks({
    cwd,
    charterHash,
    claimId,
    claimRevision,
    manifestDigest,
    kind,
    receiptId,
    childKey,
    reviewerId,
    scope,
    objectionId,
    targetReviewReceiptId,
    independentReviewReceiptId,
    receiptService: trustedReceipts,
  });
  const boundTask = typeof task === 'string' && task.includes(manifestDigest)
    ? task
    : `${String(task ?? '')}\nEvidence manifest digest: ${manifestDigest}`;
  const args = { childKey, agent, task: boundTask, ...(model ? { model } : {}), ...(outputSchema ? { outputSchema } : {}) };
  if (!fitsArgs(args)) return blockedArgs({ receiptId, childKey });
  const rpcResult = await spawnResearchWorkflow({
    pi,
    ctx,
    cwd,
    params: {
      script: CLAIM_PROVENANCE_SCRIPT,
      args,
      cwd,
      async: true,
    },
    attestation,
  });
  return {
    launched: true,
    accepted: false,
    candidateOnly: false,
    computeSkipped: false,
    attestationMode: 'host_attested',
    hostAttestation,
    receiptId,
    childKey,
    attestation,
    result: rpcResult,
  };
}
