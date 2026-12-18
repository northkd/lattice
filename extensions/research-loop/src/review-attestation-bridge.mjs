/**
 * Host-side attestation bridge connecting real pi-subagents execution points
 * (`rpc.js` -> `subagent-executor.js` -> `subagent-runner.js` -> `run-child-session.js`)
 * to the trusted Ed25519 receipt issuer (`research-receipt-service.mjs`).
 *
 * Security boundaries enforced here:
 * - Bindings are registered in-process via `Symbol.for("pi-research-attestation-rpc.v1")`,
 *   never accepted from RPC payloads, tool arguments, or workflow outputs.
 * - Prompt delivery is verified against `run-child-session.js` `executionObservation`
 *   (`created.prompt` SHA-256 digest and byte length), never self-reported args.
 * - Model identity is extracted strictly from `message_end` assistant runtime
 *   observations (`executionObservation.resolvedModel` / `observedModel`), never
 *   from launch `candidate` or `requestedModel`.
 * - Frozen review materials are re-hashed from disk snapshots before launch and
 *   verified to have entered the delivered prompt verbatim.
 * - Run termination is decided strictly by host-recorded round receipts and
 *   host-parsed raw child artifacts, never by workflow return JSON.
 */
import fs from 'node:fs';
import { canonicalJson, sha256Bytes } from './canonical-json.mjs';
import { inspectEvidenceFile } from './evidence-manifest.mjs';
import {
  REVIEW_FORMAT_JSON,
  REVIEW_FORMAT_TEXT,
  parseReviewArtifact,
  freezeReviewInputBundle,
  reviewTextAllowed,
  verifyReviewInputBundle,
} from './reviewer.mjs';

export const RESEARCH_ATTESTATION_RPC_KEY = Symbol.for('pi-research-attestation-rpc.v1');

const SHA256_RE = /^sha256:[a-f0-9]{64}$/;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const TRUSTED_OBSERVATION_SOURCES = new Set(['run-child-session', 'foreground-execution']);

function attestationRegistry() {
  const existing = globalThis[RESEARCH_ATTESTATION_RPC_KEY];
  if (existing === undefined) {
    const map = new Map();
    globalThis[RESEARCH_ATTESTATION_RPC_KEY] = map;
    return map;
  }
  if (!(existing instanceof Map)) {
    throw new Error('research-attestation-bridge-unavailable');
  }
  return existing;
}

/**
 * Register a one-shot in-process attestation closure for a single RPC requestId.
 * Mirrors the local `pi-research-budget-rpc.v1` binding pattern in `rpc.js`.
 */
export function registerRpcAttestationBinding({ requestId, method = 'spawn', cwd, parentSessionId, hooks }) {
  if (typeof requestId !== 'string' || !requestId.trim()) {
    throw new Error('research-attestation-request-id-required');
  }
  if (!hooks || typeof hooks !== 'object') {
    throw new Error('research-attestation-hooks-required');
  }
  const canonicalCwd = fs.realpathSync(cwd);
  const registry = attestationRegistry();
  let claimed = false;
  let disposed = false;

  registry.set(requestId, {
    version: 1,
    method,
    async bindAttestation(actualCtx) {
      const actualCwd = typeof actualCtx?.cwd === 'string' ? fs.realpathSync(actualCtx.cwd) : null;
      const actualSessionId = actualCtx?.sessionManager?.getSessionId?.();
      if (actualCwd !== canonicalCwd || actualSessionId !== parentSessionId || claimed) {
        throw new Error('research-attestation-scope-mismatch');
      }
      claimed = true;
      return {
        hooks,
        dispose() {
          if (!disposed) {
            disposed = true;
            hooks.dispose?.();
          }
        },
      };
    },
  });

  return {
    wasClaimed: () => claimed,
    unregister() {
      registry.delete(requestId);
    },
  };
}

/**
 * Verify that a settled child carries real host runtime observations emitted by
 * `pi-subagents/src/runs/background/run-child-session.js` (actual `created.prompt`
 * delivery digest and actual `message_end` assistant model identity).
 * Never falls back to `child.model` (launch `candidate`) or `requestedModel`.
 */
export function verifyDeliveredChildObservation(child, childParams = {}) {
  const singleChild = Array.isArray(child?.results) && child.results.length === 1 ? child.results[0] : null;
  const obs = child?.executionObservation ?? singleChild?.executionObservation ?? null;
  if (!obs || typeof obs !== 'object' || !TRUSTED_OBSERVATION_SOURCES.has(obs.source) || obs.version !== 1) {
    return {
      ok: false,
      reason: 'missing_child_execution_observation',
      detail: 'Child did not emit a host executionObservation from run-child-session or foreground-execution.',
    };
  }
  if (obs.promptDelivered !== true || typeof obs.deliveredPromptDigest !== 'string' || !SHA256_RE.test(obs.deliveredPromptDigest)) {
    return {
      ok: false,
      reason: 'child_prompt_delivery_unconfirmed',
      detail: 'run-child-session did not confirm created.prompt delivery digest.',
    };
  }
  const taskText = typeof childParams?.task === 'string' ? childParams.task : null;
  if (taskText === null) {
    return { ok: false, reason: 'missing_child_task_text' };
  }
  const taskBytes = Buffer.from(taskText, 'utf8');
  const taskDigest = sha256Bytes(taskBytes);
  const promptWrapper = typeof obs.promptWrapper === 'string' && obs.promptWrapper.length > 0 ? obs.promptWrapper : '';
  const expectedWirePrompt = promptWrapper + taskText;
  const expectedWireBytes = Buffer.from(expectedWirePrompt, 'utf8');
  const expectedWireDigest = sha256Bytes(expectedWireBytes);
  const exactWireMatch = expectedWireDigest === obs.deliveredPromptDigest && expectedWireBytes.length === obs.deliveredPromptBytes;
  const verifiedContainedMatch = obs.authoredTaskContainedInDeliveredPrompt === true
    && obs.containedTaskDigest === taskDigest
    && obs.containedTaskBytes === taskBytes.length
    && typeof obs.deliveredPromptBytes === 'number'
    && obs.deliveredPromptBytes >= taskBytes.length;
  if (!exactWireMatch && !verifiedContainedMatch) {
    return {
      ok: false,
      reason: 'delivered_prompt_digest_mismatch',
      detail: `Actual created.prompt bytes (${obs.deliveredPromptDigest}) do not match or verbatim-contain bound task (${expectedWireDigest}).`,
    };
  }

  const resolvedModel = obs.resolvedModel ?? child?.resolvedModel ?? singleChild?.resolvedModel ?? null;
  const rawProvider = typeof resolvedModel?.provider === 'string' && resolvedModel.provider.trim()
    ? resolvedModel.provider.trim()
    : (typeof obs.observedProvider === 'string' && obs.observedProvider.trim() ? obs.observedProvider.trim() : null);
  const rawModel = typeof resolvedModel?.model === 'string' && resolvedModel.model.trim()
    ? resolvedModel.model.trim()
    : (typeof obs.observedModel === 'string' && obs.observedModel.trim() ? obs.observedModel.trim() : null);
  const observedModel = rawModel
    ? (rawProvider && !rawModel.includes('/') ? `${rawProvider}/${rawModel}` : rawModel)
    : null;
  const observedProvider = rawProvider ?? (observedModel && observedModel.includes('/') ? observedModel.split('/')[0] : null);

  return {
    ok: true,
    taskText,
    taskDigest,
    deliveredPromptDigest: obs.deliveredPromptDigest,
    deliveredPromptBytes: obs.deliveredPromptBytes,
    promptWrapper: promptWrapper || null,
    observedProvider,
    observedModel,
    assistantMessageObserved: obs.assistantMessageObserved === true,
    cleanTerminalAssistantStop: obs.cleanTerminalAssistantStop === true,
  };
}

/**
 * Re-verify the frozen immutable material bundle on disk AND confirm that every
 * frozen material digest + verbatim UTF-8 snapshot text entered the child prompt.
 */
function framedMaterial(item) {
  const bytes = fs.readFileSync(item.snapshotPath);
  const text = bytes.toString('utf8');
  if (!reviewTextAllowed(text) || !Buffer.from(text).equals(bytes) || sha256Bytes(bytes) !== item.sha256) {
    throw new Error('immutable_material_not_deliverable');
  }
  return `<<<IMMUTABLE_MATERIAL:${item.path}@${item.sha256}>>>\n${text}\n<<<END_IMMUTABLE_MATERIAL:${item.path}>>>`;
}

export function verifyFrozenMaterialsInPrompt(cwd, materialBundle, taskText, options = {}) {
  const requireLiveMatch = options.requireLiveMatch !== false;
  const bundleCheck = verifyReviewInputBundle(cwd, materialBundle, { requireLiveMatch });
  if (!bundleCheck.ok) {
    return {
      ok: false,
      reason: bundleCheck.reason ?? 'frozen_materials_verification_failed',
      mutatedFrozenPaths: bundleCheck.mutatedFrozenPaths ?? [],
      mutatedLivePaths: bundleCheck.mutatedLivePaths ?? [],
    };
  }
  if (typeof taskText !== 'string' || !taskText.includes(bundleCheck.materialsDigest)) {
    return {
      ok: false,
      reason: 'materials_digest_missing_from_delivered_prompt',
    };
  }
  for (const item of materialBundle.materials) {
    if (!taskText.includes(item.sha256) || !taskText.includes(item.path)) {
      return {
        ok: false,
        reason: `frozen_material_reference_missing_from_prompt:${item.path}`,
      };
    }
    if (!item.snapshotPath || !taskText.includes(framedMaterial(item))) {
      return { ok: false, reason: `frozen_material_content_missing_from_prompt:${item.path}` };
    }
  }
  return {
    ok: true,
    materialsDigest: bundleCheck.materialsDigest,
    materials: materialBundle.materials.map(({ content: _c, ...rest }) => rest),
    snapshotDir: materialBundle.snapshotDir ?? null,
  };
}

function formatExpectedProducedMemory(_workflowMode, round, observedModel, parsed) {
  if (!parsed?.valid) return null;
  return [
    '# REVIEWER MEMORY',
    `Round: ${round}`,
    `Reviewer model: ${observedModel ?? 'UNOBSERVED'}`,
    `Score: ${parsed.score}`,
    `Verdict: ${parsed.verdict}`,
    '',
    '## Remaining Weaknesses',
    parsed.weaknesses || '(none reported)',
    '',
    '## Minimum Fixes',
    parsed.fixes || '(none reported)',
    '',
    '## Memory Update',
    parsed.memory || '(none reported)',
    '',
  ].join('\n');
}

function extractRawChildArtifact(child) {
  if (child?.structuredOutput !== undefined && child.structuredOutput !== null && typeof child.structuredOutput === 'object' && !Array.isArray(child.structuredOutput)) {
    return {
      responseFormat: REVIEW_FORMAT_JSON,
      rawResponse: canonicalJson(child.structuredOutput),
    };
  }
  const text = typeof child?.output === 'string' ? child.output : '';
  return {
    responseFormat: REVIEW_FORMAT_TEXT,
    rawResponse: text,
  };
}

/**
 * Build host-side Stage 3 attestation hooks for standalone `stage3-review.js`
 * (`workflowMode: 'standalone'`, keys `round-N`) or `auto-research.js`
 * (`workflowMode: 'auto-research'`, keys `review-N`).
 */
export function createStage3AttestationHooks({
  cwd,
  charterHash,
  runId,
  stageDir = 'review-stage',
  workflowMode = 'standalone',
  maxRounds = 4,
  materialBundle,
  authorizedMaterials = [],
  stage2OutputPaths = [],
  expectedExplorers = 1,
  requireLiveMatch = true,
  receiptService,
}) {
  const canonicalCwd = fs.realpathSync(cwd);
  if (!SHA256_RE.test(charterHash ?? '')) throw new Error('invalid-charter-hash');
  if (!SAFE_ID_RE.test(runId ?? '')) throw new Error('invalid-review-run-id');
  if (!receiptService || typeof receiptService.recordReviewInputDelivery !== 'function'
    || typeof receiptService.recordReviewRoundReceipt !== 'function'
    || typeof receiptService.recordReviewRunTermination !== 'function') {
    throw new Error('trusted-receipt-service-required');
  }
  const keyPattern = workflowMode === 'auto-research' ? /^review-(\d+)$/ : /^round-(\d+)$/;

  // Keep export eligibility on the host. Missing content is not consent to read a snapshot.
  const allowed = new Map(authorizedMaterials.filter(m => reviewTextAllowed(m.content)
    && sha256Bytes(m.content) === m.sha256).map(m => [m.path, m.sha256]));
  const auto = workflowMode === 'auto-research';
  const outputs = new Set(stage2OutputPaths);
  const initialMaterialsDigest = materialBundle.materialsDigest;
  const authorKey = /^(?:screen|plan|explorer-[1-8]|experiment-[1-6])$/;
  const outstanding = new Set();
  let reviewing = false;
  function checkAutoKey(key) {
    if (auto && (typeof key !== 'string' || (!/^review-[1-4]$/.test(key) && (!authorKey.test(key) || reviewing)))) {
      attestationErrors.push('unregistered_or_late_auto_child');
      throw new Error('unregistered_or_late_auto_child');
    }
  }
  const authors = new Map();
  const originalSpecs = materialBundle.materials.map(({ path, role }) => ({ path, role }));
  const produced = new Map();
  let activeExperiment = null;
  if (auto) requireLiveMatch = true;
  const roundInputs = new Map();
  const roundRecords = [];
  const seenRawDigests = new Set();
  const attestationErrors = [];
  let expectedPreviousMemoryRaw = null;
  let expectedPreviousMemoryDigest = null;
  let terminationReceipt = null;
  let pendingTermination = null;
  let settled = false;
  let resolveSettled;
  const settledPromise = new Promise(resolve => { resolveSettled = resolve; });

  const parseRoundKey = (key) => {
    if (typeof key !== 'string') return null;
    const m = keyPattern.exec(key);
    return m ? Number(m[1]) : null;
  };

  return {
    claimLaunch({ requestId, parentSessionId }) {
      if (typeof receiptService.claimReviewLaunch !== 'function') throw new Error('review-launch-claim-unavailable');
      return receiptService.claimReviewLaunch({ cwd: canonicalCwd, charterHash, runId, requestId, parentSessionId,
        materialsDigest: initialMaterialsDigest, initial: auto });
    },
    getState() {
      return {
        runId,
        workflowMode,
        rounds: roundRecords.map(r => ({
          round: r.round,
          childRunId: r.childRunId,
          ok: r.ok,
          observedProvider: r.roundReceipt.observedProvider,
          observedModel: r.roundReceipt.observedModel,
          deliveryDigest: r.deliveryReceipt.receiptDigest,
          roundDigest: r.roundReceipt.receiptDigest,
        })),
        attestationErrors: [...attestationErrors],
        terminationReceipt,
        settled,
      };
    },
    waitForSettlement: () => settledPromise,

    async beforeChildLaunch({ key, childParams }) {
      checkAutoKey(key);
      if (auto && authorKey.test(key)) {
        if (outstanding.has(key) || authors.has(key)) throw new Error('duplicate_auto_child');
        outstanding.add(key);
      }
      if (auto && /^experiment-\d+$/.test(key)) {
        if (activeExperiment || !outputs.size || [...outputs].some(p => !produced.has(p) && inspectEvidenceFile(canonicalCwd, p).status !== 'missing')) {
          throw new Error('stage2_output_already_exists');
        }
        activeExperiment = key;
      }
      const roundNum = parseRoundKey(key);
      if (roundNum === null) return;
      const check = verifyReviewInputBundle(canonicalCwd, materialBundle, { requireLiveMatch });
      if (!check.ok) {
        const msg = check.reason ?? 'material_mutated_after_launch';
        attestationErrors.push(msg);
        throw new Error(msg);
      }
      if (attestationErrors.length > 0) {
        throw new Error(attestationErrors[0]);
      }
      if (auto && roundNum === 1) {
        if (!authors.has('plan') || !authors.has('screen') || !authors.has('experiment-1') || outstanding.size
            || !Number.isInteger(expectedExplorers) || expectedExplorers < 1 || expectedExplorers > 8
            || Array.from({ length: expectedExplorers }, (_, i) => `explorer-${i + 1}`).some(k => !authors.has(k))
            || !produced.size || produced.size !== outputs.size || activeExperiment) throw new Error('stage2_evidence_incomplete');
        receiptService.recordReviewAuthors({ cwd: canonicalCwd, charterHash, runId, initialMaterialsDigest,
          materialsDigest: materialBundle.materialsDigest, authors: [...authors.values()], outputBindings: [...produced.values()] });
        reviewing = true;
      }
      // Compact RPC args carry only references. Expand at the host/child boundary,
      // then require the complete framed bytes again in the observed wire prompt.
      if (typeof childParams?.task !== 'string') throw new Error('missing_review_task');
      const authored = sha256Bytes(childParams.task);
      const referenced = materialBundle.materials.filter(item => item.content === undefined);
      if (referenced.some(item => allowed.get(item.path) !== item.sha256)) throw new Error('review_material_withheld');
      const expanded = referenced.length ? `${childParams.task}\n${referenced.map(framedMaterial).join('\n')}` : childParams.task;
      if (Buffer.byteLength(expanded) > 1024 * 1024) throw new Error('expanded_review_task_too_large');
      roundInputs.set(roundNum, { authored, expanded: sha256Bytes(expanded) });
      childParams.task = expanded;
      if (roundNum !== roundRecords.length + 1 || roundNum > maxRounds) {
        const msg = `unexpected_review_round_sequence:${roundNum}`;
        attestationErrors.push(msg);
        throw new Error(msg);
      }
    },

    async afterChildSettled({ key, childParams, child }) {
      checkAutoKey(key);
      if (auto && authorKey.test(key)) {
        if (!outstanding.has(key)) throw new Error('unlaunched_auto_child');
        const obs = verifyDeliveredChildObservation(child, childParams);
        if (!obs.ok || !obs.assistantMessageObserved || !obs.observedModel || !obs.observedProvider
            || child.ok !== true || child.stopped || child.interrupted || child.detached || !SAFE_ID_RE.test(child.runId ?? '') || authors.has(key)) {
          throw new Error('stage2_author_not_observed');
        }
        outstanding.delete(key);
        authors.set(key, { childRunId: child.runId, observedModel: obs.observedModel, observedProvider: obs.observedProvider });
        if (!key.startsWith('experiment-')) return;
        const result = child.structuredOutput;
        if (activeExperiment !== key || result?.status !== 'completed' || !Array.isArray(result.evidence) || !result.evidence.length
            || !verifyReviewInputBundle(canonicalCwd, materialBundle, { requireLiveMatch: true }).ok) throw new Error('stage2_invalid_evidence');
        // Never infer execution ownership from the child response or file appearance.
        const scope = { cwd: canonicalCwd, charterHash, runId, key, childRunId: child.runId };
        const witness = await receiptService.lookupStage2Execution?.({ ...scope });
        if (!witness || Object.entries(scope).some(([field, value]) => witness[field] !== value)
            || witness.exitCode !== 0 || !SHA256_RE.test(witness.executionDigest ?? '')
            || !Array.isArray(witness.outputs) || witness.outputs.length !== result.evidence.length) {
          throw new Error('stage2_execution_not_witnessed');
        }
        const pendingOutputs = new Map(produced);
        for (const file of result.evidence) {
          if (!outputs.has(file) || pendingOutputs.has(file)) throw new Error('stage2_undeclared_or_reused_output');
          const info = inspectEvidenceFile(canonicalCwd, file);
          const expected = witness.outputs.find(item => item.path === file);
          if (info.status !== 'verified' || !info.bytes || info.bytes > 65536 || !expected
              || info.bytes !== expected.bytes || info.sha256 !== expected.sha256) throw new Error('stage2_output_not_attested');
          pendingOutputs.set(file, { key, childRunId: child.runId, executionDigest: witness.executionDigest,
            path: file, sha256: info.sha256, bytes: info.bytes });
        }
        const frozen = freezeReviewInputBundle(canonicalCwd, [...originalSpecs, ...[...pendingOutputs.keys()].map(path => ({ path, role: 'experiment' }))]);
        for (const item of frozen.materials) {
          const expected = pendingOutputs.get(item.path);
          if (!reviewTextAllowed(item.content) || (allowed.has(item.path) && allowed.get(item.path) !== item.sha256)
              || (expected && (item.sha256 !== expected.sha256 || item.bytes !== expected.bytes))) throw new Error('stage2_material_withheld_or_changed');
        }
        for (const [file, binding] of pendingOutputs) {
          produced.set(file, binding);
          allowed.set(file, binding.sha256);
        }
        materialBundle = { ...frozen, materials: frozen.materials.map(({ content: _content, ...item }) => item) };
        activeExperiment = null;
        // Use the existing runner projection. Only public references cross the VM boundary.
        return { executionReceipt: { kind: 'stage2-materials', materialsDigest: frozen.materialsDigest,
          materials: materialBundle.materials.map(({ path, role, bytes, sha256 }) => ({ path, role, bytes, sha256 })) } };
      }
      const roundNum = parseRoundKey(key);
      if (roundNum === null) return undefined;
      if (roundNum !== roundRecords.length + 1) {
        attestationErrors.push(`round_${roundNum}_out_of_order`);
        return undefined;
      }

      const obsCheck = verifyDeliveredChildObservation(child, childParams);
      if (!obsCheck.ok) {
        attestationErrors.push(`round_${roundNum}:${obsCheck.reason}`);
        return undefined;
      }
      const boundInput = roundInputs.get(roundNum);
      if (!boundInput || boundInput.expanded !== obsCheck.taskDigest) {
        attestationErrors.push(`round_${roundNum}:expanded_task_digest_mismatch`);
        return undefined;
      }
      const matCheck = verifyFrozenMaterialsInPrompt(canonicalCwd, materialBundle, obsCheck.taskText, { requireLiveMatch });
      if (!matCheck.ok) {
        attestationErrors.push(`round_${roundNum}:${matCheck.reason}`);
        return undefined;
      }

      const childRunId = typeof child?.runId === 'string' && SAFE_ID_RE.test(child.runId) ? child.runId : null;
      if (!childRunId) {
        attestationErrors.push(`round_${roundNum}:missing_child_run_id`);
        return undefined;
      }

      let previousMemoryDigest = null;
      let previousMemoryBytesCount = 0;
      if (roundNum > 1) {
        if (typeof expectedPreviousMemoryRaw !== 'string' || !expectedPreviousMemoryDigest) {
          attestationErrors.push(`round_${roundNum}:missing_prior_round_memory`);
          return undefined;
        }
        if (!obsCheck.taskText.includes(expectedPreviousMemoryRaw)) {
          attestationErrors.push(`round_${roundNum}:previous_memory_missing_from_delivered_prompt`);
          return undefined;
        }
        previousMemoryDigest = expectedPreviousMemoryDigest;
        previousMemoryBytesCount = Buffer.byteLength(expectedPreviousMemoryRaw, 'utf8');
      }

      const deliveryReceipt = receiptService.recordReviewInputDelivery({
        cwd: canonicalCwd,
        charterHash,
        runId,
        round: roundNum,
        childRunId,
        inputDeliveryMode: 'immutable_bundle',
        materialsBindingMode: 'canonical_manifest',
        immutableSnapshotDir: matCheck.snapshotDir,
        requireLiveMaterialsUnchanged: requireLiveMatch === true,
        materials: matCheck.materials,
        materialsDigest: matCheck.materialsDigest,
        inputDigest: boundInput.authored,
        expandedTaskDigest: boundInput.expanded,
        deliveredPromptDigest: obsCheck.deliveredPromptDigest,
        deliveredPromptBytes: obsCheck.deliveredPromptBytes,
        promptWrapper: obsCheck.promptWrapper,
        previousMemoryDigest,
        previousMemoryBytesCount,
      });

      const { responseFormat, rawResponse } = extractRawChildArtifact(child);
      let parsed;
      try {
        parsed = parseReviewArtifact(rawResponse, responseFormat);
      } catch (err) {
        parsed = { valid: false, parseErrors: [err?.message ?? 'parse_failed'] };
      }
      const rawDigest = sha256Bytes(Buffer.from(rawResponse, 'utf8'));
      const duplicateResponse = seenRawDigests.has(rawDigest);
      seenRawDigests.add(rawDigest);

      const childExecutionOk = child?.ok === true
        && child?.stopped !== true
        && child?.detached !== true
        && child?.interrupted !== true
        && obsCheck.assistantMessageObserved === true;

      const requestedModel = typeof childParams?.model === 'string' && childParams.model.trim()
        ? childParams.model.trim()
        : (typeof child?.results?.[0]?.requestedModel === 'string' && child.results[0].requestedModel.trim()
            ? child.results[0].requestedModel.trim()
            : null);

      const roundOk = childExecutionOk && parsed.valid === true && !duplicateResponse && Boolean(obsCheck.observedModel);
      const producedMemoryRaw = roundOk
        ? formatExpectedProducedMemory(workflowMode, roundNum, obsCheck.observedModel, parsed)
        : null;
      const producedMemoryDigest = producedMemoryRaw !== null
        ? sha256Bytes(Buffer.from(producedMemoryRaw, 'utf8'))
        : null;

      const roundReceipt = receiptService.recordReviewRoundReceipt({
        cwd: canonicalCwd,
        charterHash,
        runId,
        round: roundNum,
        childRunId,
        ok: roundOk,
        requestedModel,
        observedProvider: obsCheck.observedProvider,
        observedModel: obsCheck.observedModel,
        materialsDigest: matCheck.materialsDigest,
        responseFormat,
        rawResponse,
        producedMemoryDigest,
      });

      if (!roundOk) {
        if (!childExecutionOk) attestationErrors.push(`round_${roundNum}:child_execution_failed`);
        if (!parsed.valid) attestationErrors.push(`round_${roundNum}:invalid_review_artifact`);
        if (duplicateResponse) attestationErrors.push(`round_${roundNum}:duplicate_raw_response`);
        if (!obsCheck.observedModel) attestationErrors.push(`round_${roundNum}:observed_model_missing`);
      }

      roundRecords.push({
        round: roundNum,
        childRunId,
        ok: roundOk,
        duplicateResponse,
        parsed,
        deliveryReceipt,
        roundReceipt,
      });
      expectedPreviousMemoryRaw = producedMemoryRaw;
      expectedPreviousMemoryDigest = producedMemoryDigest;

      return {
        inputDeliveryReceipt: {
          receiptDigest: deliveryReceipt.receiptDigest,
          materialsDigest: deliveryReceipt.materialsDigest,
          inputDigest: deliveryReceipt.inputDigest,
          deliveredPromptDigest: deliveryReceipt.deliveredPromptDigest ?? null,
          previousMemoryDigest: deliveryReceipt.previousMemoryDigest,
        },
        roundReceipt: {
          receiptDigest: roundReceipt.receiptDigest,
          rawResponseDigest: roundReceipt.rawResponseDigest,
          ok: roundReceipt.ok,
          materialsDigest: roundReceipt.materialsDigest,
          observedProvider: roundReceipt.observedProvider,
          observedModel: roundReceipt.observedModel,
        },
      };
    },

    async onWorkflowSettled({ state, error, workflowValue }) {
      if (pendingTermination) {
        terminationReceipt = receiptService.recordReviewRunTermination(pendingTermination);
        pendingTermination = null;
        settled = true;
        return terminationReceipt;
      }
      if (settled) return terminationReceipt;

      if (state === 'complete') {
        const expected = roundRecords.at(-1)?.parsed;
        const status = expected?.score >= 6 && ['ready', 'almost'].includes(expected.verdict)
          ? 'candidate_pending_host_verification' : 'max_rounds_reached_pending_host_verification';
        if (workflowValue?.status !== status || !Array.isArray(workflowValue.rounds)
            || workflowValue.rounds.length !== roundRecords.length || roundRecords.some((r, i) => {
              const row = workflowValue.rounds[i];
              return row?.round !== r.round || row.childRunId !== r.childRunId
                || row.inputDigest !== r.deliveryReceipt.inputDigest || row.rawResponseDigest !== r.roundReceipt.rawResponseDigest
                || row.materialsDigest !== r.deliveryReceipt.materialsDigest || row.hostBindingErrors?.length;
            })) attestationErrors.push('workflow_result_not_verified');
      }
      let terminalState;
      let terminationReason;
      if (state === 'stopped') {
        terminalState = 'aborted';
        terminationReason = typeof error === 'string' && error ? error : 'workflow_stopped';
      } else if (attestationErrors.length > 0 || roundRecords.some(r => !r.ok || r.duplicateResponse || !r.roundReceipt.observedModel)) {
        terminalState = 'blocked';
        terminationReason = attestationErrors.join('; ') || 'host_round_attestation_blocked';
      } else if (state !== 'complete' || roundRecords.length === 0) {
        terminalState = 'failed';
        terminationReason = typeof error === 'string' && error ? error : 'workflow_failed_without_rounds';
      } else {
        const last = roundRecords.at(-1);
        const thresholdMet = Boolean(last?.parsed?.valid && last.parsed.score >= 6 && ['ready', 'almost'].includes(last.parsed.verdict));
        if (thresholdMet) {
          terminalState = 'converged';
          terminationReason = `host_verified_convergence_round_${last.round}`;
        } else if (roundRecords.length >= maxRounds) {
          terminalState = 'max_rounds_reached';
          terminationReason = `host_verified_max_rounds_${maxRounds}`;
        } else {
          terminalState = 'truncated';
          terminationReason = 'workflow_ended_before_convergence_or_max_rounds';
        }
      }

      const terminalInput = {
        cwd: canonicalCwd,
        charterHash,
        runId,
        stageDir,
        maxRounds,
        completedRounds: roundRecords.length,
        roundReceiptDigests: roundRecords.map(r => ({
          round: r.round,
          childRunId: r.childRunId,
          receiptDigest: r.roundReceipt.receiptDigest,
          rawResponseDigest: r.roundReceipt.rawResponseDigest,
        })),
        finalRoundDigest: roundRecords.length > 0 ? roundRecords.at(-1).roundReceipt.receiptDigest : null,
        terminalState,
        terminationReason,
      };
      try {
        terminationReceipt = receiptService.recordReviewRunTermination(terminalInput);
      } catch (cause) {
        pendingTermination = terminalInput;
        resolveSettled({ terminationReceipt: null, status: 'unconfirmed', attestationErrors: [...attestationErrors, 'termination_write_failed'], rounds: roundRecords });
        throw cause;
      }
      settled = true;
      resolveSettled({ terminationReceipt, attestationErrors: [...attestationErrors], rounds: roundRecords });
      return terminationReceipt;
    },

    onLaunchFailed(err) {
      if (!settled) {
        settled = true;
        attestationErrors.push(`launch_failed:${err?.message ?? String(err)}`);
        resolveSettled({ terminationReceipt: null, attestationErrors: [...attestationErrors], rounds: roundRecords });
      }
    },

    dispose() {
      if (!settled) {
        settled = true;
        resolveSettled({ terminationReceipt, attestationErrors: [...attestationErrors], rounds: roundRecords });
      }
    },
  };
}

/**
 * Build host-side claim provenance attestation hooks for real `author`,
 * `review`, `counterexample`, or `objection_resolution` subagent runs.
 */
export function createClaimExecutionAttestationHooks({
  cwd,
  charterHash,
  claimId,
  claimRevision = 1,
  manifestDigest,
  kind,
  receiptId,
  childKey = `claim-${kind}`,
  reviewerId,
  scope,
  objectionId,
  targetReviewReceiptId,
  independentReviewReceiptId,
  receiptService,
}) {
  const canonicalCwd = fs.realpathSync(cwd);
  if (!SHA256_RE.test(charterHash ?? '')) throw new Error('invalid-charter-hash');
  if (!SAFE_ID_RE.test(claimId ?? '')) throw new Error('invalid-claim-id');
  if (!SHA256_RE.test(manifestDigest ?? '')) throw new Error('invalid-manifest-digest');
  if (!['author', 'review', 'counterexample', 'objection_resolution'].includes(kind)) {
    throw new Error('invalid-execution-receipt-kind');
  }
  if (!SAFE_ID_RE.test(receiptId ?? '')) throw new Error('invalid-receipt-id');
  if (!receiptService || typeof receiptService.recordExecutionReceipt !== 'function') {
    throw new Error('trusted-receipt-service-required');
  }

  let executionReceipt = null;
  const attestationErrors = [];
  let settled = false;
  let resolveSettled;
  const settledPromise = new Promise(resolve => { resolveSettled = resolve; });

  return {
    getState: () => ({ receiptId, kind, claimId, claimRevision, executionReceipt, attestationErrors: [...attestationErrors], settled }),
    waitForSettlement: () => settledPromise,

    async afterChildSettled({ key, childParams, child }) {
      if (key !== childKey) return undefined;
      const obsCheck = verifyDeliveredChildObservation(child, childParams);
      if (!obsCheck.ok) {
        attestationErrors.push(obsCheck.reason);
        return undefined;
      }
      if (!obsCheck.taskText.includes(manifestDigest)) {
        attestationErrors.push('claim_manifest_digest_missing_from_delivered_prompt');
        return undefined;
      }
      const timedOut = child?.terminalOutcome?.reason === 'timeout' || child?.results?.some?.(r => r?.timedOut === true);
      const executionStatus = timedOut
        ? 'timed_out'
        : (child?.ok === true && child?.stopped !== true && child?.detached !== true && child?.interrupted !== true && obsCheck.assistantMessageObserved === true)
          ? 'completed'
          : 'failed';
      const requestedModel = typeof childParams?.model === 'string' && childParams.model.trim()
        ? childParams.model.trim()
        : (typeof child?.results?.[0]?.requestedModel === 'string' && child.results[0].requestedModel.trim()
            ? child.results[0].requestedModel.trim()
            : null);
      const structured = child?.structuredOutput && typeof child.structuredOutput === 'object' && !Array.isArray(child.structuredOutput)
        ? child.structuredOutput
        : {};

      const payload = {
        cwd: canonicalCwd,
        charterHash,
        receiptId,
        kind,
        claimId,
        claimRevision,
        manifestDigest,
        executionStatus,
        requestedModel,
        observedProvider: obsCheck.observedProvider,
        observedModel: obsCheck.observedModel,
      };
      if (kind === 'review') {
        payload.reviewerId = typeof reviewerId === 'string' && reviewerId.trim() ? reviewerId.trim() : receiptId;
        payload.verdict = typeof structured.verdict === 'string' ? structured.verdict : 'undetermined';
        payload.substantiveObjections = Array.isArray(structured.substantiveObjections) ? structured.substantiveObjections : [];
        payload.unresolvedObligations = Array.isArray(structured.unresolvedObligations) ? structured.unresolvedObligations : [];
      } else if (kind === 'counterexample') {
        payload.scope = typeof scope === 'string' ? scope : (typeof structured.scope === 'string' ? structured.scope : '');
        payload.scientificOutcome = typeof structured.scientificOutcome === 'string' ? structured.scientificOutcome : null;
        payload.counterexamples = Array.isArray(structured.counterexamples) ? structured.counterexamples : [];
      } else if (kind === 'objection_resolution') {
        payload.objectionId = objectionId;
        payload.targetReviewReceiptId = targetReviewReceiptId;
        payload.evidenceManifestDigest = manifestDigest;
        payload.independentReviewReceiptId = independentReviewReceiptId;
        payload.outcome = typeof structured.outcome === 'string' ? structured.outcome : 'unresolved';
      }

      executionReceipt = receiptService.recordExecutionReceipt(payload);
      return {
        executionReceipt: {
          receiptId: executionReceipt.receiptId,
          receiptDigest: executionReceipt.receiptDigest,
          kind: executionReceipt.kind,
          executionStatus: executionReceipt.executionStatus,
          observedProvider: executionReceipt.observedProvider,
          observedModel: executionReceipt.observedModel,
        },
      };
    },

    async onWorkflowSettled() {
      if (!settled) {
        settled = true;
        resolveSettled({ executionReceipt, attestationErrors: [...attestationErrors] });
      }
    },

    onLaunchFailed(err) {
      if (!settled) {
        settled = true;
        attestationErrors.push(`launch_failed:${err?.message ?? String(err)}`);
        resolveSettled({ executionReceipt: null, attestationErrors: [...attestationErrors] });
      }
    },

    dispose() {
      if (!settled) {
        settled = true;
        resolveSettled({ executionReceipt, attestationErrors: [...attestationErrors] });
      }
    },
  };
}
