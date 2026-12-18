import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { createResearchSessionService, createResearchSessionStore, FALLBACK_RESEARCH_LOOP_ROOT, ResearchSessionError } from './research-session-service.mjs';
import { createResearchDispatchService, createResearchDispatchStore } from './research-dispatch-service.mjs';
import { createResearchCommunicationService, createResearchCommunicationStore } from './research-communication-service.mjs';
import { createResearchCollaborationService, createResearchCollaborationStore, ResearchCollaborationError } from './research-collaboration-service.mjs';
import { createResearchRouterStore } from './research-router-store.mjs';
import { createResearchBlackboardService } from './research-blackboard-service.mjs';
import { createResearchSupervisorService, createResearchSupervisorStore, ResearchSupervisorError } from './research-supervisor-service.mjs';
import { createResearchReceiptService } from './research-receipt-service.mjs';
import { extractTrustedAssistantModel } from '../session-host/event-status.mjs';

export * from './research-session-service.mjs';
export * from './research-dispatch-service.mjs';
export * from './research-communication-service.mjs';
export * from './research-collaboration-service.mjs';
export * from './research-dispatch-receipts.mjs';
export * from './research-router-store.mjs';
export * from './research-blackboard-service.mjs';
export * from './research-supervisor-service.mjs';
export * from './research-receipt-service.mjs';

const LOCAL_OWNERS = ['["host","inert-operator"]', '["urn:pi-dashboard:local-operator","local-operator"]'];
const SESSION_RESTRICTIONS_SCHEMA = 'pi-research-session-restrictions.v1';
const SHA256_RE = /^sha256:[a-f0-9]{64}$/;
const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Unify receipt storage across research-host/server.mjs, dashboard routes, and
 * research-loop (L/src/research-host-paths.mjs). When privateDir is
 * `<stateDir>/res-workflow`, receipts live at sibling `<stateDir>/research-receipts`.
 */
export function resolveResearchReceiptsDir({ privateDir, receiptsDir, stateDir } = {}) {
  if (typeof receiptsDir === 'string' && path.isAbsolute(receiptsDir)) return path.resolve(receiptsDir);
  if (typeof stateDir === 'string' && path.isAbsolute(stateDir)) return path.join(path.resolve(stateDir), 'research-receipts');
  if (typeof privateDir === 'string' && path.isAbsolute(privateDir)) {
    const resolved = path.resolve(privateDir);
    return path.basename(resolved) === 'res-workflow'
      ? path.join(path.dirname(resolved), 'research-receipts')
      : path.join(resolved, 'research-receipts');
  }
  throw new TypeError('research-receipts-directory-unresolvable');
}

export function resolveSessionRestrictionsDir({ privateDir, sessionRestrictionsDir, stateDir } = {}) {
  if (typeof sessionRestrictionsDir === 'string' && path.isAbsolute(sessionRestrictionsDir)) return path.resolve(sessionRestrictionsDir);
  if (typeof stateDir === 'string' && path.isAbsolute(stateDir)) return path.join(path.resolve(stateDir), 'research-session-restrictions');
  if (typeof privateDir === 'string' && path.isAbsolute(privateDir)) {
    const resolved = path.resolve(privateDir);
    return path.basename(resolved) === 'res-workflow'
      ? path.join(path.dirname(resolved), 'research-session-restrictions')
      : path.join(resolved, 'research-session-restrictions');
  }
  throw new TypeError('research-session-restrictions-directory-unresolvable');
}

function assertNoSymlinks(targetPath) {
  const resolved = path.resolve(targetPath);
  let cursor = path.parse(resolved).root;
  for (const part of resolved.slice(cursor.length).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part);
    try {
      const stat = fs.lstatSync(cursor);
      if (stat.isSymbolicLink()) throw new Error('restriction-store-symlink');
    } catch (err) {
      if (err.code === 'ENOENT') return;
      throw err;
    }
  }
}

function writeHostSessionRestrictionRecord(file, record) {
  const dir = path.dirname(file);
  const tmp = path.join(dir, '.' + path.basename(file) + '.' + randomUUID() + '.tmp');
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
}

function readHostSessionRestrictions(dir, { cwd, charterHash, sessionId, taskScope = 'default', requestKey = null, consumeFlag = null, now = () => new Date() }) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || !SHA256_RE.test(charterHash ?? '') || !SAFE_ID_RE.test(sessionId ?? '')) {
    return { status: 'none', restrictions: null };
  }
  const canonicalCwd = path.resolve(cwd);
  const filename = createHash('sha256').update(JSON.stringify([canonicalCwd, charterHash, sessionId, taskScope])).digest('hex') + '.json';
  const file = path.join(dir, filename);
  try {
    assertNoSymlinks(file);
  } catch (err) {
    return { status: 'fault', fault: true, error: err.message };
  }
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (err) {
    if (err.code === 'ENOENT') return { status: 'none', restrictions: null };
    return { status: 'fault', fault: true, error: err.code ?? err.message };
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 32 * 1024) {
    return { status: 'fault', fault: true, error: 'restriction-store-unsafe' };
  }
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    return { status: 'fault', fault: true, error: 'restriction-store-owner-mismatch' };
  }
  let record;
  try {
    record = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return { status: 'fault', fault: true, error: 'restriction-store-corrupt' };
  }
  if (
    !record || typeof record !== 'object' || record.schema !== SESSION_RESTRICTIONS_SCHEMA
    || record.cwd !== canonicalCwd || record.charterHash !== charterHash
    || record.sessionId !== sessionId || record.taskScope !== taskScope
  ) {
    return { status: 'fault', fault: true, error: 'restriction-store-scope-mismatch' };
  }
  const nowMs = now().getTime();
  if (record.expiresAt && Number.isFinite(Date.parse(record.expiresAt)) && Date.parse(record.expiresAt) <= nowMs) {
    return { status: 'expired', restrictions: null };
  }
  const raw = record.restrictions ?? {};
  let noDelegate = raw.noDelegate === true;
  let readOnly = raw.readOnly === true;
  let exportLimited = raw.exportLimited === true;
  let oneTimeGrantUsed = false;

  const grant = record.oneTimeGrant;
  if (
    consumeFlag && grant && typeof grant === 'object'
    && grant.allowFlag === consumeFlag
    && grant.expiresAt && Number.isFinite(Date.parse(grant.expiresAt)) && Date.parse(grant.expiresAt) > nowMs
  ) {
    const canConsumeDirect = Number.isInteger(grant.remainingUses) && grant.remainingUses >= 1;
    const canConsumeToolBound = grant.remainingUses === 0
      && grant.hostUsed !== true
      && typeof requestKey === 'string' && requestKey.length > 0
      && grant.consumedByRequestKey === requestKey;
    if (canConsumeDirect || canConsumeToolBound) {
      try {
        const updatedRecord = {
          ...record,
          oneTimeGrant: {
            ...grant,
            remainingUses: 0,
            hostUsed: true,
            consumedByRequestKey: grant.consumedByRequestKey ?? requestKey ?? null,
            hostConsumedAt: new Date(nowMs).toISOString(),
          },
          updatedAt: new Date(nowMs).toISOString(),
        };
        writeHostSessionRestrictionRecord(file, updatedRecord);
        if (consumeFlag === 'noDelegate') noDelegate = false;
        if (consumeFlag === 'readOnly') readOnly = false;
        if (consumeFlag === 'exportLimited') exportLimited = false;
        oneTimeGrantUsed = true;
      } catch {
        return { status: 'fault', fault: true, error: 'restriction-store-grant-consume-failed' };
      }
    }
  }

  return {
    status: 'active',
    record,
    oneTimeGrantUsed,
    restrictions: {
      noDelegate,
      readOnly,
      exportLimited,
      blocked: noDelegate || exportLimited,
    },
  };
}

function evaluateHostColdReadIsolation({ provenance, registered, reply, workflowDigestWithheld, hostIsolationProof }) {
  if (provenance?.role !== 'blind-reader') return null;
  const gaps = [];
  if (!registered?.id || reply?.registration === 'pending') {
    return {
      guaranteed: false,
      status: 'pending_verification',
      gaps: ['session_registration_pending'],
    };
  }
  if (workflowDigestWithheld !== true) gaps.push('workflow_digest_not_withheld');
  const proof = hostIsolationProof && typeof hostIsolationProof === 'object' ? hostIsolationProof : null;
  if (!proof || proof.enforcedByHost !== true) gaps.push('host_isolation_not_enforced');
  if (proof?.isolatedContext !== true) gaps.push('isolated_context_unproven');
  if (proof?.noAuthorMemoryInjected !== true) gaps.push('author_memory_injection_not_blocked');
  if (proof?.authorMemoryPathsBlocked !== true) gaps.push('author_memory_paths_not_blocked');
  if (proof?.crossProjectBlocked !== true) gaps.push('cross_project_materials_not_blocked');
  if (proof?.unauthorizedToolsBlocked !== true) gaps.push('unauthorized_tools_not_blocked');
  if (gaps.length > 0) {
    return {
      guaranteed: false,
      status: 'downgraded_ordinary_reading',
      gaps,
    };
  }
  return {
    guaranteed: true,
    status: 'strict_cold_read_verified',
    gaps: [],
    sessionId: registered.id,
  };
}

/** Compose the persisted research services with an authenticated native host. */
export function createResearchServices(deps) {
  if (typeof deps.privateDir !== 'string' || !path.isAbsolute(deps.privateDir)) {
    throw new TypeError('research-services-private-directory-required');
  }
  for (const name of ['getSession', 'listSessions', 'principalForSession', 'verifyParent', 'prepareSpawn', 'spawn', 'beforeLaunch', 'notifyParent', 'isLocalOperator']) {
    if (typeof deps[name] !== 'function') throw new TypeError(`research-services-${name}-required`);
  }

  const managed = !!deps.connection && !!deps.joinParticipant && !!deps.detachParticipant;
  const principalForSession = deps.principalForSession;
  const verifyParent = deps.verifyParent;
  let dispatch;
  let communication;
  let collaboration;
  let supervisor;
  const isWaitingCoordinator = (id, tenureId) => dispatch?.isWaitingCoordinator(id, tenureId) ?? false;
  const mainPolicy = verified => managed ? collaboration.getSchedulingPolicy({ parent: verified.parent, verified }) : null;
  const router = createResearchRouterStore(path.join(deps.privateDir, 'router'));
  const receiptsDir = resolveResearchReceiptsDir({
    privateDir: deps.privateDir,
    receiptsDir: deps.receiptsDir,
    stateDir: deps.stateDir,
  });
  const sessionRestrictionsDir = resolveSessionRestrictionsDir({
    privateDir: deps.privateDir,
    sessionRestrictionsDir: deps.sessionRestrictionsDir,
    stateDir: deps.stateDir,
  });
  const receipts = createResearchReceiptService({
    directory: receiptsDir,
    privateKeyFile: deps.receiptPrivateKeyFile,
    now: deps.now,
  });
  const observedModels = new Map();
  const sessionObservationEpochs = new Map();
  // Journal sequence is monotone across launches of a session. Keep the watermark
  // across invalidations, including a reopen that reuses the same live worker.
  const observedThrough = new Map();
  const unavailableWatermark = new Set();
  const currentEpoch = sessionId => sessionObservationEpochs.get(sessionId) ?? 0;
  const invalidateSessionObservation = (sessionId) => {
    if (typeof sessionId !== 'string' || !sessionId) return;
    sessionObservationEpochs.set(sessionId, currentEpoch(sessionId) + 1);
    observedModels.delete(sessionId);
    if (deps.readEvents && deps.getSession?.(sessionId)?.launchId) {
      try {
        const { lastSequence } = deps.readEvents(sessionId, { after: 0, limit: 1 });
        if (!Number.isSafeInteger(lastSequence)) throw new Error('missing-sequence');
        observedThrough.set(sessionId, Math.max(observedThrough.get(sessionId) ?? 0, lastSequence));
        unavailableWatermark.delete(sessionId);
      } catch { unavailableWatermark.add(sessionId); }
    }
  };
  const TRUSTED_HOST_EVENT_SOURCES = new Set(['keeper-journal', 'session-host', 'host-runtime']);
  const onSessionEvent = (sessionId, event, meta = {}) => {
    if (typeof sessionId !== 'string' || !sessionId || !event || typeof event !== 'object') return;
    // Require explicit host-runtime witness metadata; reject omitted metadata,
    // gateway/plugin-forwarded frames, external HTTP events, and external sessions
    // so untrusted channels can never impersonate host model observation.
    if (meta?.trustedHostRuntime !== true || !TRUSTED_HOST_EVENT_SOURCES.has(meta?.source)) return;
    const session = deps.getSession?.(sessionId);
    if (unavailableWatermark.has(sessionId) || session?.external === true || (session?.launchId && session.launchId !== meta.launchId)) return;
    const obs = extractTrustedAssistantModel(event);
    if (!obs?.observedModel) return;
    if (session?.launchId || meta.sequence !== undefined || observedThrough.has(sessionId)) {
      if (!Number.isSafeInteger(meta.sequence) || meta.sequence <= (observedThrough.get(sessionId) ?? 0)) return;
      observedThrough.set(sessionId, meta.sequence);
    }
    if (observedModels.size >= 4096 && !observedModels.has(sessionId)) {
      const oldest = observedModels.keys().next().value;
      if (oldest !== undefined) observedModels.delete(oldest);
    }
    observedModels.set(sessionId, {
      observedProvider: obs.observedProvider,
      observedModel: obs.observedModel,
      epoch: currentEpoch(sessionId),
      reportAttempt: meta.reportAttempt,
      launchId: session?.launchId,
      observedAt: (deps.now ? deps.now() : new Date()).toISOString(),
    });
  };
  const peekObservedModel = (sessionId) => {
    if (typeof sessionId !== 'string' || !sessionId) return null;
    const entry = observedModels.get(sessionId);
    const activeEpoch = currentEpoch(sessionId);
    const current = deps.getSession?.(sessionId);
    if (!entry || entry.epoch !== activeEpoch || current?.external || entry.launchId !== current?.launchId) return null;
    return entry;
  };
  const readSessionRestrictions = scope => readHostSessionRestrictions(sessionRestrictionsDir, { ...scope, now: deps.now });
  const blackboard = createResearchBlackboardService({ directory: path.join(deps.privateDir, 'blackboard'),
    historical: scope => [...dispatch.listFindings(scope), ...communication.listFindings(scope)] });
  const harvestFinding = (scope, entry) => {
    try { blackboard.harvest(scope, entry); } catch { /* The durable dispatch or message ledger still supplies the finding. */ }
    try { supervisor?.onFindingPublished?.({ scope, finding: entry }); } catch { /* Supervisor telemetry never blocks findings. */ }
  };
  const readResearchScope = deps.readResearchScope ?? (async ({ cwd, ownerKey }) => {
    try {
      const root = deps.researchLoopRoot ?? process.env.PI_RESEARCH_LOOP_ROOT ?? FALLBACK_RESEARCH_LOOP_ROOT;
      if (!path.isAbsolute(root)) return null;
      const { readResearchCharterBinding } = await import(pathToFileURL(path.join(root, 'src', 'charter-binding.mjs')).href);
      const owners = LOCAL_OWNERS.includes(ownerKey) ? LOCAL_OWNERS : [ownerKey];
      const bindings = owners.map(owner => ({ ownerKey: owner, binding: readResearchCharterBinding({ cwd, ownerKey: owner, privateDir: deps.privateDir }) }))
        .filter(({ binding }) => binding.status !== 'not-adopted');
      if (bindings.length !== 1 || bindings[0].binding.status !== 'current') return null;
      const { adoptionId, currentCharterHash } = bindings[0].binding;
      return { cwd, ownerKey: bindings[0].ownerKey, adoptionId, charterHash: currentCharterHash };
    } catch { return null; }
  });

  const sessions = createResearchSessionService({
    store: createResearchSessionStore(path.join(deps.privateDir, 'session-reservations')),
    getSession: deps.getSession,
    listSessions: deps.listSessions,
    history: deps.history,
    verifyParent,
    principalForSession,
    prepareSpawn: deps.prepareSpawn,
    pendingPluginRefRegistry: deps.pendingPluginRefRegistry,
    pendingPrincipalOwnerRegistry: deps.pendingPrincipalOwnerRegistry,
    initialPrompts: deps.initialPrompts,
    researchLoopRoot: deps.researchLoopRoot,
    getWorkflowContext: (scope, assignment) => {
      const peers = dispatch.startupPeers(scope, assignment);
      try {
        const snap = blackboard.snapshot(scope, 5, Infinity, ['conclusion', 'finding'], { excludeSuperseded: true });
        return { peers, entries: snap.entries, blackboardVersion: snap.version, blackboardVersionHash: snap.versionHash, blackboardStatus: snap.counts.total === 0 ? 'empty' : 'ok' };
      } catch (err) {
        return { peers, blackboardStatus: 'read_failed', blackboardError: err?.code ?? err?.message ?? 'blackboard-read-failed' };
      }
    },
    spawn: async (cwd, options) => {
      const result = await deps.spawn(cwd, options);
      try { deps.onSpawnResult?.(cwd, result); } catch { /* The host retains its process watchdog. */ }
      return result;
    },
    beforeSpawn: deps.beforeLaunch,
    spawnStrategy: deps.spawnStrategy,
    isCompleted: token => (dispatch?.isCompleted(token) ?? false) || (communication?.isCompleted(token) ?? false),
    isWaitingCoordinator,
    isRecoveringSession: session => dispatch?.isRecoveringSession(session) ?? false,
    unregisteredReservations: () => dispatch?.unregisteredReservations() ?? [],
    ...(managed ? {
      getSchedulingPolicy: input => collaboration.getSchedulingPolicy(input),
      checkSchedulingCapacity: input => collaboration.checkSchedulingCapacity(input),
      assertDispatchAllowed: input => collaboration.assertDispatchAllowed(input),
      acquireSchedulingReservation: input => collaboration.acquireSchedulingReservation(input),
      releaseSchedulingReservation: token => collaboration.releaseSchedulingReservation(token),
    } : {}),
    isLocalOperator: deps.isLocalOperator,
    readSessionRestrictions,
    onSessionSpawned: ({ parent, verified, provenance, reply, registered, workflowDigestWithheld, hostIsolationProof }) => {
      if (registered?.id) invalidateSessionObservation(registered.id);
      const isolation = evaluateHostColdReadIsolation({
        provenance,
        registered,
        reply,
        workflowDigestWithheld,
        hostIsolationProof,
      });
      if (!isolation) return null;
      if (!isolation.guaranteed) {
        // Never mint a strict ColdReadIsolationReceipt from workflowDigestWithheld alone.
        return {
          coldReadIsolationReceiptId: null,
          coldReadIsolationStatus: isolation.status,
          coldReadIsolationGaps: isolation.gaps,
        };
      }
      const rec = receipts.recordColdReadIsolationReceipt({
        cwd: verified.cwd,
        charterHash: verified.charterHash,
        receiptId: `cold-read-${provenance.spawnToken}`,
        sessionId: isolation.sessionId,
        parentSessionId: parent.id,
        spawnToken: provenance.spawnToken,
        role: provenance.role,
        guaranteed: true,
        isolatedContext: true,
        noAuthorMemoryInjected: true,
        authorMemoryPathsBlocked: true,
        crossProjectBlocked: true,
        unauthorizedToolsBlocked: true,
        workflowDigestWithheld: true,
      });
      return {
        coldReadIsolationReceiptId: rec.receiptId,
        coldReadIsolationStatus: isolation.status,
        coldReadIsolationGaps: [],
      };
    },
  });

  const authorizeRetainedReport = async input => {
    try { return await sessions.authorize(input); }
    catch (error) {
      if (!managed || !(error instanceof ResearchSessionError) || error.code !== 'research-session-parent-not-joined') throw error;
      const parent = deps.getSession(input.sessionId);
      if (!parent) throw error;
      const access = await deps.accessFor(parent.cwd, { principal: input.principal, expiresAt: input.expiresAt, write: false });
      if (!access.canReadHistory || !(await access.canReadHistory(parent))) throw error;
      await access.revalidate();
      const binding = collaboration.retainedBinding(parent);
      if (!binding) throw error;
      return { parent, ...binding };
    }
  };

  dispatch = createResearchDispatchService({
    store: createResearchDispatchStore(path.join(deps.privateDir, 'dispatch')),
    getSession: deps.getSession,
    listSessions: deps.listSessions,
    history: deps.history,
    authorize: authorizeRetainedReport,
    recentRouterDecision: (scope, sessionId, at) => {
      try { return router.recentForSession(scope, sessionId, at); }
      catch { return null; } // Telemetry is independent of dispatch admission.
    },
    harvestFinding,
    createSession: sessions.create,
    activateSession: sessions.activate,
    releaseSession: sessions.release,
    resumeSession: deps.resumeSession,
    // Dashboard connection/keeper loss is not a worker exit witness.
    isSessionProcessGone: id => {
      const row = deps.getSession(id) ?? deps.history?.().find(s=>s.id===id);
      return !!row?.launchId && row.workerExit?.launchId === row.launchId && deps.isSessionProcessGone?.(id) === true;
    },
    snapshotExecutionModel: peekObservedModel,
    clearTerminalReport: (token, reopenedById) => communication?.clearTerminalReport?.(token, reopenedById),
    hasOpenParentRequest: id => communication?.hasOpenParentRequest?.(id) ?? false,
    isSessionCompleted: token => communication?.isCompleted(token) ?? false,
    isHibernatedSupervisor: id => supervisor?.isHibernatedSupervisor(id) === true,
    onPlanDispatched: event => supervisor?.onPlanDispatched(event),
    onTaskReceipt: event => supervisor?.onTaskReceipt(event),
    readSessionRestrictions,
    onTaskAttemptStarted: ({ sessionId }) => {
      if (sessionId) invalidateSessionObservation(sessionId);
    },
    onTaskExecutionSettled: ({ plan, task, session }) => {
      // Strictly consume host-observed assistant `message_end` identity from
      // this attempt only. Never fall back to configured `session.model` or a
      // prior task's observation.
      const targetSessionId = task.sessionId ?? session?.id ?? null;
      const candidate = task.settlementModel ?? null;
      if (targetSessionId) invalidateSessionObservation(targetSessionId);
      const attempt = task.reopenCount ?? 0;
      // A reused worker may finish an old turn after reopen. Until a native
      // producer witnesses this attempt explicitly, its model is unknown.
      const observed = (candidate?.reportAttempt ?? 0) === attempt ? candidate : null;
      const settledAt = task.reportedAt ?? task.finishedAt ?? (deps.now ? deps.now() : new Date()).toISOString();
      const dispatchReceipt = receipts.recordDispatchTaskExecution({
        cwd: plan.cwd,
        charterHash: plan.charterHash,
        adoptionId: plan.adoptionId,
        planId: plan.id,
        taskId: task.id,
        attempt,
        sessionId: targetSessionId,
        spawnToken: task.spawnToken ?? null,
        role: task.role,
        stage: task.stage,
        executionStatus: task.status,
        requestedModel: task.requestedModel ?? null,
        observedProvider: observed?.observedProvider ?? null,
        observedModel: observed?.observedModel ?? null,
        evidence: task.evidence ?? [],
        evidenceManifestDigest: task.evidenceManifestDigest ?? null,
        error: task.error ?? null,
        settledAt,
      });
      if (
        task.claimBinding && typeof task.claimBinding === 'object'
        && ['author', 'review', 'counterexample', 'objection_resolution'].includes(task.claimBinding.kind)
        && observed?.observedModel
      ) {
        const binding = task.claimBinding;
        const manifestDigest = task.evidenceManifestDigest ?? binding.manifestDigest;
        if (typeof manifestDigest === 'string' && SHA256_RE.test(manifestDigest)) {
          try {
            receipts.recordExecutionReceipt({
              cwd: plan.cwd,
              charterHash: plan.charterHash,
              receiptId: binding.receiptId ?? `claim-dispatch-${dispatchReceipt.receiptId}`,
              kind: binding.kind,
              claimId: binding.claimId,
              claimRevision: binding.claimRevision ?? 1,
              manifestDigest,
              executionStatus: task.status,
              requestedModel: task.requestedModel ?? null,
              observedProvider: observed.observedProvider,
              observedModel: observed.observedModel,
              ...(binding.reviewerId ? { reviewerId: binding.reviewerId } : {}),
              ...(binding.verdict ? { verdict: binding.verdict } : {}),
              ...(Array.isArray(binding.substantiveObjections) ? { substantiveObjections: binding.substantiveObjections } : {}),
              ...(Array.isArray(binding.unresolvedObligations) ? { unresolvedObligations: binding.unresolvedObligations } : {}),
              ...(binding.scope ? { scope: binding.scope } : {}),
              ...(binding.scientificOutcome ? { scientificOutcome: binding.scientificOutcome } : {}),
              ...(Array.isArray(binding.counterexamples) ? { counterexamples: binding.counterexamples } : {}),
              ...(binding.objectionId ? { objectionId: binding.objectionId } : {}),
              ...(binding.targetReviewReceiptId ? { targetReviewReceiptId: binding.targetReviewReceiptId } : {}),
              ...(binding.independentReviewReceiptId ? { independentReviewReceiptId: binding.independentReviewReceiptId } : {}),
              ...(binding.outcome ? { outcome: binding.outcome } : {}),
            });
          } catch { /* Invalid claim binding never invalidates the dispatch task receipt. */ }
        }
      }
      return dispatchReceipt;
    },
    bindDeferredPeerMessages: input => communication.bindDeferredPeerMessages(input),
    expireDeferredPeerMessages: input => communication.expireDeferredPeerMessages(input),
    notifyParent: deps.notifyParent,
    beforeLaunch: deps.beforeLaunch,
    ...(managed ? {
      getSchedulingPolicy: input => collaboration.getSchedulingPolicy(input),
      checkSchedulingCapacity: input => collaboration.checkSchedulingCapacity(input),
      assertDispatchAllowed: input => collaboration.assertDispatchAllowed(input),
    } : {}),
    principalForSession,
  });

  communication = createResearchCommunicationService({
    store: createResearchCommunicationStore(path.join(deps.privateDir, 'communication')),
    getSession: deps.getSession,
    listSessions: deps.listSessions,
    history: deps.history,
    authorize: sessions.authorize,
    verifyHistoricalChild: async ({ parent, principal, expiresAt }) => {
      const verified = await verifyParent({ parent, principal, expiresAt });
      return { parent, ...verified, cwd: parent.cwd };
    },
    releaseSession: sessions.release,
    activateSession: sessions.activate,
    resumeSession: deps.resumeSession,
    authorizeRetainedReport,
    beforeResume: async ({ parent, verified, child, childVerified, resuming }) => {
      const childEnded = ['ended', 'closed', 'archived'].includes(child?.status);
      if (managed) {
        collaboration.assertDispatchAllowed({ parent, verified });
        if (!childEnded) collaboration.assertDispatchAllowed({ parent: child, verified: childVerified });
      }
      // Only enforce the process-launch resource floor when reactivating a
      // capacity-released or exited child. Replying to or guiding an already-live
      // child launches no process and must stay available during memory pressure.
      if (resuming) await deps.beforeLaunch({ parent: child });
    },
    reportAssignment: input => dispatch.handle(input),
    reopenAssignment: input => dispatch.reopenAssignment(input),
    isAssignmentNonActive: token => dispatch.isAssignmentNonActive(token),
    getPeerContext: (id, verified) => mainPolicy(verified)?.mainSessionId === id ? null : dispatch.getPeerContext(id, verified),
    getMainPeerContext: verified => dispatch.getMainPeerContext(verified, mainPolicy(verified)),
    getPeerTask: input => dispatch.getPeerTask(input),
    blackboard,
    harvestFinding,
    isAssignmentCompleted: token => dispatch.isCompleted(token),
    isHibernatedSupervisor: id => supervisor?.isHibernatedSupervisor(id) === true,
    wakeSupervisor: (id, reason) => supervisor?.wakeSupervisor(id, reason),
    childrenPending: id => dispatch.isWaitingCoordinator(id),
    commitWithChildren: (verified, commit) => dispatch.checkChildrenResolved(verified, commit),
    notifyParent: deps.notifyParent,
    principalForSession,
  });

  collaboration = createResearchCollaborationService({
    store: createResearchCollaborationStore(path.join(deps.privateDir, 'collaboration')),
    listSessions: deps.history ?? deps.listSessions,
    connection: access => deps.connection ? deps.connection(access) : Promise.reject(new ResearchCollaborationError(503, 'research-collaboration-unavailable')),
    verifySelected: (parent, actor) => verifyParent({ parent, principal: actor.principal, expiresAt: actor.expiresAt }),
    join: (access, sessionId) => deps.joinParticipant ? deps.joinParticipant(access, sessionId) : Promise.reject(new ResearchCollaborationError(503, 'research-collaboration-unavailable')),
    detach: (access, sessionId) => deps.detachParticipant ? deps.detachParticipant(access, sessionId) : Promise.reject(new ResearchCollaborationError(503, 'research-collaboration-unavailable')),
    listPlans: scope => dispatch.listForScope(scope),
    listCommunications: scope => communication.listForScope(scope),
    readResearchScope,
    researchState: scope => ({ routerState: router.snapshot(scope), blackboard: blackboard.snapshot(scope, 50) }),
    supervisionSnapshot: (scope, tenureId) => supervisor?.snapshotForScope(scope, tenureId) ?? null,
    onTenureChanged: change => supervisor?.onTenureChanged(change),
    manageQueue: input => dispatch.manageQueue(input),
    suspendSessions: (ids, reason, tenureId) => dispatch.suspendSessions(ids, reason, tenureId),
    isSessionCompleted: token => dispatch.isCompleted(token) || communication.isCompleted(token),
    isWaitingCoordinator,
    isRecoveringSession: session => dispatch.isRecoveringSession(session),
    onChanged: () => dispatch.tick(),
    sendMainTask: deps.notifyParent,
  });

  supervisor = createResearchSupervisorService({
    store: createResearchSupervisorStore(path.join(deps.privateDir, 'supervision')),
    autoProvision: deps.autoProvisionSupervisor === true,
    getSession: deps.getSession,
    listSessions: deps.listSessions,
    history: deps.history,
    authorize: sessions.authorize,
    createSession: sessions.create,
    resumeSession: deps.resumeSession,
    isSessionProcessGone: deps.isSessionProcessGone,
    notifyParent: deps.notifyParent,
    terminateSession: deps.terminateSession,
    sendShutdownHint: deps.sendShutdownHint,
    markManualClose: deps.markManualClose,
    hasPendingUiRequest: deps.hasPendingUiRequest,
    hasPendingPromptRequests: deps.hasPendingPromptRequests,
    hasSubscriber: deps.hasSubscriber,
    hasOpenRequests: id => communication.hasOpenRequests?.(id) === true,
    hasActivePlans: (mainId, tenureId) => dispatch.isWaitingCoordinator(mainId, tenureId),
    listActiveTenures: () => collaboration.listActiveTenures(),
    principalForSession,
    ...(deps.supervisorIdleHibernateMs !== undefined ? { idleHibernateMs: deps.supervisorIdleHibernateMs } : {}),
    ...(deps.supervisorExternalWaitHibernateMs !== undefined ? { externalWaitHibernateMs: deps.supervisorExternalWaitHibernateMs } : {}),
    ...(deps.supervisorPeriodicCheckMs !== undefined ? { periodicCheckMs: deps.supervisorPeriodicCheckMs } : {}),
  });

  const unsubscribeReceipts = deps.subscribeReceiptAcks?.(async (sessionId, promptId) => {
    if (promptId?.startsWith('research-supervisor-ev-')) return supervisor.acknowledgeReceipt(sessionId, promptId);
    if (promptId?.startsWith('research-message-')) return communication.acknowledgeReceipt(sessionId, promptId);
    return dispatch.acknowledgeReceipt(sessionId, promptId);
  });
  let disposed = false;
  return {
    dispatch,
    communication,
    collaboration,
    sessions,
    supervisor,
    receipts,
    receiptsDir,
    sessionRestrictionsDir,
    onSessionEvent,
    invalidateSessionObservation,
    getObservedModel: sessionId => {
      const entry = observedModels.get(sessionId);
      if (!entry || entry.epoch !== currentEpoch(sessionId)) return null;
      return { observedProvider: entry.observedProvider, observedModel: entry.observedModel, observedAt: entry.observedAt };
    },
    router: {
      async handle({ body, principal, expiresAt }) {
        if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !['sessionId', 'decision'].includes(key))
            || typeof body.sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(body.sessionId)) {
          throw new ResearchSessionError(400, 'research-router-request-invalid');
        }
        const scope = await sessions.authorize({ sessionId: body.sessionId, principal, expiresAt });
        if (!scope.ownerKey || scope.parent.originDeviceId) throw new ResearchSessionError(404, 'research-session-parent-not-joined');
        const decisionId = router.record(scope, scope.parent.id, body.decision);
        await dispatch.correlateRouterDecision(scope, scope.parent.id, body.decision.decidedAt);
        return { status: 'ok', decisionId };
      },
    },
    tick: async () => {
      const settled = await Promise.all([dispatch.tick(), communication.tick(), supervisor.tick()]);
      if (!disposed) {
        const recovery = receipts.recoverReviewTerminations();
        if (recovery.failures.length) throw new Error(`review-termination-recovery-failed:${recovery.failures[0].error}`);
      }
      return settled;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      unsubscribeReceipts?.();
      dispatch.dispose();
      communication.dispose();
      supervisor.dispose();
    },
  };
}
