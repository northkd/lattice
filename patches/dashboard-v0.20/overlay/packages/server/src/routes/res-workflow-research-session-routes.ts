/**
 * Dedicated local loopback road for the native `research_session` tool.
 *
 * The caller supplies only role/task/stage and the parent session id sourced
 * from its tool context. This route derives cwd, owner, charter and adoption
 * from the parent's exact persisted res-workflow membership; no destination,
 * project, model or tenant is accepted from the request body.
 */
import fs from "node:fs";
import { pollResponse } from "./research-poll.js";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { getDashboardConfigDir } from "@blackbelt-technology/pi-dashboard-shared/dashboard-paths.js";
import { readSessionMeta } from "@blackbelt-technology/pi-dashboard-shared/session-meta.js";
import type { ResearchSessionProvenance } from "@blackbelt-technology/pi-dashboard-shared/research-session.js";
import { LOCAL_OPERATOR, isLocalOperator, sessionPrincipalOf } from "../identity/session-access.js";
import { resolveInstalledResearchLoopRoot, type ResWorkflowAccess } from "../res-workflow/adoption-service.js";
import type { ResWorkflowSpawnRef } from "../res-workflow/participants.js";
import type { ResWorkflowIdentity } from "../res-workflow/access.js";
import type { PendingPluginRefRegistry } from "../pending/pending-plugin-ref-registry.js";
import type { PendingPrincipalOwnerRegistry } from "../pending/pending-principal-owner-registry.js";
import type { SessionManager } from "../session/memory-session-manager.js";
import type { SessionOptions, SpawnResult } from "../spawn-process/process-manager.js";
import type { PendingResumeIntentRegistry } from "../pending/pending-resume-intent-registry.js";
import { sessionFromMeta } from "../session/session-scanner.js";
import type { SpawnStrategy } from "@blackbelt-technology/pi-dashboard-shared/config.js";
import { clampSpawnRegisterTimeoutMs } from "@blackbelt-technology/pi-dashboard-shared/config.js";
import type { NetworkGuard } from "./route-deps.js";
import { hasLocalCredential } from "../auth/local-credential.js";
import { isGenuinelyLocal } from "../auth/localhost-guard.js";
import { ResWorkflowError } from "../res-workflow/adoption-service.js";
import { readBoundedRegular } from "../res-workflow/safe-files.js";
import type { DashboardSession } from "@blackbelt-technology/pi-dashboard-shared/types.js";
import type { ArchivedSessionSummary } from "@blackbelt-technology/pi-dashboard-shared/browser-protocol.js";
import type { ResWorkflowConnection } from "@blackbelt-technology/pi-dashboard-shared/res-workflow.js";
import type { Terminate } from "../spawn-process/session-terminator.js";
import { createResearchChildAutoRetire } from "../res-workflow/research-child-auto-retire.js";
import {
  createResearchServices,
  resolveResearchReceiptsDir,
  resolveSessionRestrictionsDir,
  ResearchCollaborationError,
  ResearchSessionError,
  ResearchSupervisorError,
} from "../../../../../research-host/services/index.mjs";

export interface ResearchSessionInitialPromptRegistry {
  enqueue(cwd: string, prompt: string, spawnToken?: string): boolean;
  remove?(cwd: string, spawnToken?: string): boolean | void;
}

const TRUSTED_HOST_EVENT_SOURCES = new Set(["keeper-journal", "session-host", "host-runtime"]);

/**
 * Build the dashboard `subscribeEvents` adapter for `registerResWorkflowResearchSessionRoutes`.
 *
 * Security boundary:
 * - Only genuinely host-owned runtime streams (`trustedHostRuntime === true` with an
 *   allowlisted host source such as `keeper-journal`, `session-host`, or `host-runtime`)
 *   emitting real `message_end` `assistant` events may feed host model observation.
 * - Ordinary `piGateway` / bridge / plugin `event_forward` frames originate inside
 *   the Pi agent process and MUST NEVER impersonate host proof; they are explicitly
 *   classified `trustedHostRuntime: false` (`source: "pi-gateway-bridge"`) so
 *   unwitnessed sessions stay explicitly `unknown` (`observedModel: null`).
 */
export function createDashboardResearchEventSubscriber(deps: {
  subscribeTrustedHostEvents?: ResearchSessionRouteDeps["subscribeEvents"];
  subscribeGatewayBridgeEvents?: (listener: (sessionId: string, event: unknown) => void) => (() => void) | void;
}): NonNullable<ResearchSessionRouteDeps["subscribeEvents"]> {
  return (listener) => {
    const cleanups: Array<() => void> = [];
    if (typeof deps.subscribeTrustedHostEvents === "function") {
      const off = deps.subscribeTrustedHostEvents((sessionId, event, meta) => {
        if (meta?.trustedHostRuntime !== true || !meta?.source || !TRUSTED_HOST_EVENT_SOURCES.has(meta.source)) return;
        const record = event && typeof event === "object" && !Array.isArray(event)
          ? (event as { type?: unknown; message?: { role?: unknown } })
          : null;
        if (record?.type !== "message_end" || record.message?.role !== "assistant") return;
        listener(sessionId, event, {
          source: meta.source,
          trustedHostRuntime: true,
          ...(typeof meta.sequence === "number" ? { sequence: meta.sequence } : {}),
          ...(typeof meta.launchId === 'string' ? { launchId: meta.launchId } : {}),
          ...(Number.isSafeInteger(meta.reportAttempt) ? { reportAttempt: meta.reportAttempt } : {}),
        });
      });
      if (typeof off === "function") cleanups.push(off);
    }
    if (typeof deps.subscribeGatewayBridgeEvents === "function") {
      const off = deps.subscribeGatewayBridgeEvents((sessionId, event) => {
        // Bridge/plugin events are untrusted agent-side reports; never upgrade to host proof.
        listener(sessionId, event, { source: "pi-gateway-bridge", trustedHostRuntime: false });
      });
      if (typeof off === "function") cleanups.push(off);
    }
    return () => {
      for (const off of cleanups) {
        try { off(); } catch { /* ignore */ }
      }
    };
  };
}

/** Resume the exact worker identity, including workers already moved to history. */
export function createResearchSessionResumer(deps: {
  sessionManager: Pick<SessionManager, "get" | "restore" | "update">;
  pendingResumeIntents: Pick<PendingResumeIntentRegistry, "record" | "consume">;
  researchNative: ResearchSessionRouteDeps['researchNative'];
  spawn(cwd: string, options: SessionOptions): Promise<SpawnResult>;
  spawnStrategy(): SpawnStrategy;
  registrationTimeoutMs(): number;
  isProcessGone(sessionId: string): boolean;
  findLiveSessionBySessionFile(sessionFile: string): string | undefined;
  onSpawnResult(cwd: string, result: SpawnResult, strategy: SpawnStrategy, registrationTimeoutMs: number): void;
}): NonNullable<ResearchSessionRouteDeps["resumeSession"]> {
  const pendingAttempts = new Map<string, object>();
  return async (session, options) => {
    if (!session?.cwd || !session.sessionFile || !fs.existsSync(session.sessionFile)) {
      console.info(`[res-workflow] reopen rejected session=${session?.id ?? "unknown"} reason=session-file-unavailable`);
      return { success: false, message: "session file unavailable for resume" };
    }
    if (!options?.launchId || !options.spawnToken || !session.launchId || session.workerExit?.launchId !== session.launchId
        || !deps.researchNative || deps.spawnStrategy() !== 'headless') throw Error('research resume evidence unavailable');
    if (!deps.isProcessGone(session.id)) {
      console.info(`[res-workflow] reopen guarded session=${session.id} reason=already-active`);
      return { success: false, code: "SPAWN_ERRNO", message: "Session is still running" };
    }
    const liveHolder = deps.findLiveSessionBySessionFile(session.sessionFile);
    if (liveHolder && liveHolder !== session.id) {
      console.info(`[res-workflow] reopen guarded session=${session.id} reason=session-file-already-live`);
      return { success: false, code: "SPAWN_ERRNO", message: "Session file already has a live worker" };
    }
    if (deps.sessionManager.get(session.id)?.resuming) {
      console.info(`[res-workflow] reopen guarded session=${session.id} reason=already-resuming`);
      return { success: false, code: "SPAWN_ERRNO", message: "Session is already being resumed" };
    }
    if (!deps.sessionManager.get(session.id)) {
      // register() preserves resident pluginRefs. Hydrate an archived worker
      // before register() and its full sidecar save can erase the original bag.
      const meta = readSessionMeta(session.sessionFile) ?? { cwd: session.cwd, status: "ended" as const };
      deps.sessionManager.restore({ ...sessionFromMeta(session.id, session.sessionFile,
        path.dirname(session.sessionFile), meta, fs.statSync(session.sessionFile).mtimeMs), status: "ended" });
    }
    deps.sessionManager.update(session.id, { status: "ended", resuming: true });
    deps.pendingResumeIntents.record(session.id, "front");
    const attempt = {};
    pendingAttempts.set(session.id, attempt);
    let launched = false;
    try {
      const strategy = deps.spawnStrategy();
      const registrationTimeoutMs = clampSpawnRegisterTimeoutMs(deps.registrationTimeoutMs());
      console.info(`[res-workflow] reopen launch session=${session.id} strategy=${strategy}`);
      const researchLaunch = deps.researchNative.launch(options.spawnToken,session.cwd,options.launchId,session);
      const result = await deps.spawn(session.cwd, {
        sessionFile: session.sessionFile, mode: "continue", strategy, researchLaunch, spawnToken:options.spawnToken,
      });
      if (!result.success && !result.pid && !result.process && ['DIR_MISSING','PI_NOT_FOUND'].includes(result.code ?? '')
          && researchLaunch.refused()) return {...result,notStarted:true};
      launched = result.success;
      console.info(`[res-workflow] reopen ${launched ? "accepted" : "rejected"} session=${session.id} strategy=${strategy} pid=${result.pid ?? "none"} code=${result.code ?? "none"}`);
      if (launched) {
        try { deps.onSpawnResult(session.cwd, result, strategy, registrationTimeoutMs); }
        catch {
          // A launched process still owns the transcript if tracking fails.
          // Keep dispatch awaiting its registration instead of rolling back.
          console.warn(`[res-workflow] reopen tracking-error session=${session.id}`);
        }
        const pendingSession = deps.sessionManager.get(session.id);
        const clearPending = () => {
          if (pendingAttempts.get(session.id) !== attempt) return;
          pendingAttempts.delete(session.id);
          // Registration replaces this object. An old process exit must not
          // clear a later session's placement or resume state.
          if (deps.sessionManager.get(session.id) === pendingSession && pendingSession?.resuming) {
            deps.pendingResumeIntents.consume(session.id);
            deps.sessionManager.update(session.id, { resuming: false });
          }
        };
        // The watchdog also covers tmux launches with no ChildProcess handle.
        const timer = setTimeout(clearPending, registrationTimeoutMs);
        timer.unref?.();
        result.process?.once("exit", () => {
          clearTimeout(timer);
          clearPending();
        });
      }
      return result;
    } catch (error) {
      console.info(`[res-workflow] reopen launch-error session=${session.id}`);
      throw error;
    } finally {
      if (!launched) {
        pendingAttempts.delete(session.id);
        deps.pendingResumeIntents.consume(session.id);
        deps.sessionManager.update(session.id, { resuming: false });
      }
    }
  };
}

export interface ResearchSessionRouteDeps {
  networkGuard: NetworkGuard;
  sessionManager: Pick<SessionManager, "get" | "listAll">;
  accessFor(cwd: string, identity: ResWorkflowIdentity): Promise<ResWorkflowAccess>;
  history?(): (DashboardSession | ArchivedSessionSummary)[];
  connection?(access: ResWorkflowAccess): Promise<ResWorkflowConnection>;
  joinParticipant?(access: ResWorkflowAccess, sessionId: string): Promise<unknown>;
  detachParticipant?(access: ResWorkflowAccess, sessionId: string): Promise<unknown>;
  prepareSpawn(cwd: string, identity: ResWorkflowIdentity, verified?: { ownerKey?: string; researchSession?: ResearchSessionProvenance }): Promise<ResWorkflowSpawnRef>;
  pendingPluginRefRegistry: Pick<PendingPluginRefRegistry, "file" | "remove">;
  pendingPrincipalOwnerRegistry: Pick<PendingPrincipalOwnerRegistry, "file" | "remove">;
  initialPrompts: ResearchSessionInitialPromptRegistry;
  researchNative?: ReturnType<typeof import('../rpc-keeper/research-native.js').createResearchNative>;
  spawn(cwd: string, options: Pick<SessionOptions, "model" | "strategy" | "researchLaunch"> & { spawnToken: string }): Promise<SpawnResult>;
  resumeSession?(session: { id: string; cwd: string; sessionFile?: string;launchId?:string;workerExit?:{launchId:string} }, options?: { spawnToken?: string;launchId?:string }): Promise<SpawnResult>; 
  isSessionProcessGone?(sessionId: string): boolean;
  spawnStrategy?(): SpawnStrategy;
  /** Called after a launch so the host can arm its watchdog/pid registry. */
  onSpawnResult?(cwd: string, result: SpawnResult): void;
  isResolverActive(): boolean;
  researchLoopRoot?: string;
  privateDir?: string;
  receiptsDir?: string;
  sessionRestrictionsDir?: string;
  receiptPrivateKeyFile?: string;
  notifyParent?(sessionId: string, text: string, promptId: string): boolean | Promise<boolean>;
  subscribeReceiptAcks?(handler: (sessionId: string, promptId: string) => void): () => void;
  /** Shared session terminator for auto-retiring finished Multi-Agent children. */
  terminateSession?: Terminate;
  /** Advisory graceful `{ type: "shutdown" }` hint sent before escalating to `terminateSession`. */
  sendShutdownHint?(sessionId: string): boolean;
  /** Mark a retiring child as intentionally closed (`live: false, closedReason: "manual"`). */
  markManualClose?(sessionId: string): void;
  /** Fallback unregister when process death is confirmed before bridge unregister lands. */
  unregisterIfAlive?(sessionId: string): void;
  hasPendingUiRequest?(sessionId: string): boolean;
  hasPendingPromptRequests?(sessionId: string): boolean;
  hasSubscriber?(sessionId: string): boolean;
  /** Optional subscription to trusted host runtime session events (for assistant model observation). */
  subscribeEvents?(listener: (sessionId: string, event: unknown, meta?: { source?: string; trustedHostRuntime?: boolean; sequence?: number; launchId?: string; reportAttempt?: number }) => void): (() => void) | void;
  /**
   * Optional server-trusted human UI/operator confirmation verifier for publication
   * authorization. Without a trusted interactive human confirmation channel,
   * POST /api/res-workflow/publication-confirmations returns pending_user_confirmation
   * rather than treating local-token/localhost/LOCAL_OPERATOR as human consent.
   */
  verifyHumanPublicationConfirmation?(input: {
    request: FastifyRequest;
    principal: { iss: string; sub: string } | null;
    cwd: string;
    claimId: string;
    claimRevision: number;
    manifestDigest: string;
    acceptanceVersion: string;
    purpose: string;
    target: string;
  }): Promise<{ confirmed: boolean; confirmedBy?: string; channel?: string; reason?: string } | null> | { confirmed: boolean; confirmedBy?: string; channel?: string; reason?: string } | null;
  /** Test/config overrides for auto-retirement timing windows. */
  autoRetireSettleGraceMs?: number;
  autoRetireShutdownGraceMs?: number;
  /** Enable default-on tenure-persistent supervision auto-provisioning. */
  autoProvisionSupervisor?: boolean;
}

function sameOwner(a: { iss: string; sub: string } | null | undefined, b: { iss: string; sub: string } | null | undefined): boolean {
  return !!a && !!b && a.iss === b.iss && a.sub === b.sub;
}

/** Default verifier: the same persisted membership/adoption/charter proof the hook uses. */
export function createDefaultResearchSessionVerifier(deps: Pick<ResearchSessionRouteDeps, "sessionManager" | "researchLoopRoot" | "privateDir">) {
  const privateDir = deps.privateDir ?? path.join(getDashboardConfigDir(), "res-workflow");
  return async ({ parent, principal }: { parent: any; principal: { iss: string; sub: string } | null | undefined; expiresAt?: number | null }) => {
    if (!parent || typeof parent.id !== "string" || typeof parent.cwd !== "string" || typeof parent.sessionFile !== "string") {
      throw new ResearchSessionError(404, "research-session-parent-not-found");
    }
    let cwd: string;
    try { cwd = fs.realpathSync(parent.cwd); } catch { throw new ResearchSessionError(404, "research-session-parent-not-found"); }
    if (cwd !== parent.cwd) throw new ResearchSessionError(404, "research-session-parent-not-joined");
    if (principal && !isLocalOperator(principal)) {
      if (!sameOwner(parent.principalOwner, principal)) throw new ResearchSessionError(404, "research-session-parent-not-found");
    } else if (!principal && parent.principalOwner) {
      throw new ResearchSessionError(404, "research-session-parent-not-found");
    }
    const root = deps.researchLoopRoot ?? await resolveInstalledResearchLoopRoot();
    const module = await import(pathToFileURL(path.join(root, "src", "workbench-context.mjs")).href);
    if (typeof module.inspectWorkbenchRecordContext !== "function") throw new ResearchSessionError(503, "research-session-verifier-unavailable");
    let inspection: any;
    try {
      const live = deps.sessionManager.get(parent.id);
      const registered = (live === parent || (parent.nativeRegistrationConfirmed === true && parent.live === true
        && live?.sessionFile === parent.sessionFile && live?.cwd === parent.cwd && live?.id === parent.id))
        && ['active', 'idle', 'streaming'].includes(parent.status);
      inspection = module.inspectWorkbenchRecordContext({
        cwd,
        sessionManager: {
          getSessionId: () => parent.id,
          getSessionFile: () => parent.sessionFile,
          // The authenticated gateway registration owns these fields before Pi
          // flushes its first JSONL. The persisted owner/membership is still read
          // and checked by the native verifier; corrupt existing files fail.
          ...(registered ? { getHeader: () => ({ type: 'session', id: parent.id, cwd: parent.cwd }) } : {}),
        },
      }, { privateDir, ...(parent.principalOwner ? { expectedOwnerKey: JSON.stringify([parent.principalOwner.iss, parent.principalOwner.sub]) } : {}) });
    } catch {
      throw new ResearchSessionError(503, "research-workbench-proof-unavailable");
    }
    if (inspection.status !== 'ready') {
      if (inspection.status === 'not-joined') throw new ResearchSessionError(404, 'research-session-parent-not-joined');
      const code = /^research-workbench-[a-z-]+$/.test(inspection.error ?? '') ? inspection.error : 'research-workbench-proof-unavailable';
      throw new ResearchSessionError(inspection.status === 'unavailable' ? 503 : 409, code);
    }
    const context = inspection.context;
    if (!context || context.sessionId !== parent.id) throw new ResearchSessionError(404, "research-session-parent-not-joined");
    return { cwd, charterHash: context.charterHash, adoptionId: context.adoptionId, ownerKey: inspection.ownerKey };
  };
}

export function registerResWorkflowResearchSessionRoutes(fastify: FastifyInstance, deps: ResearchSessionRouteDeps) {
  const verifyParent = createDefaultResearchSessionVerifier(deps);
  const verifyLaunch = async ({ parent }: { parent: any }) => {
    // Ordinary session ownership/membership still governs dispatch. The retired
    // task grant is not a second authorization or expiry gate for either mode.
    // Background launches retain the exact existing mainline resource floor;
    // an earlier successful plan call is not an enduring resource permit.
    const root = deps.researchLoopRoot ?? await resolveInstalledResearchLoopRoot();
    const module = await import(pathToFileURL(path.join(root, "..", "mainline-supervision", "src", "core.mjs")).href);
    const supervision = new module.MainlineStore(parent.cwd);
    if (!supervision.resourceGate().ok) throw new ResearchSessionError(409, "research-session-resource-budget-unavailable");
  };
  const privateDir = deps.privateDir ?? path.join(getDashboardConfigDir(), "res-workflow");
  const receiptsDir = resolveResearchReceiptsDir({ privateDir, receiptsDir: deps.receiptsDir });
  const sessionRestrictionsDir = resolveSessionRestrictionsDir({ privateDir, sessionRestrictionsDir: deps.sessionRestrictionsDir });
  const native = deps.researchNative;
  const project = (row:any)=> native ? native.project(row) : row;
  const getSession = (id:string)=>project(deps.sessionManager.get(id));
  const services = createResearchServices({
    privateDir,
    receiptsDir,
    sessionRestrictionsDir,
    receiptPrivateKeyFile: deps.receiptPrivateKeyFile,
    getSession,
    listSessions: () => deps.sessionManager.listAll().map(project),
    history: deps.history ? ()=>deps.history!().map(project) : undefined,
    accessFor: deps.accessFor,
    connection: deps.connection,
    joinParticipant: deps.joinParticipant,
    detachParticipant: deps.detachParticipant,
    verifyParent,
    prepareSpawn: deps.prepareSpawn,
    pendingPluginRefRegistry: deps.pendingPluginRefRegistry,
    pendingPrincipalOwnerRegistry: deps.pendingPrincipalOwnerRegistry,
    initialPrompts: deps.initialPrompts,
    researchLoopRoot: deps.researchLoopRoot,
    spawn: async (cwd:string,options:Parameters<ResearchSessionRouteDeps['spawn']>[1])=>{
      if (!native || options.strategy!=='headless') throw Error('research native launch unavailable');
      const researchLaunch=native.launch(options.spawnToken,cwd);
      const result=await deps.spawn(cwd,{...options,researchLaunch});
      if (!result.success && !result.pid && !result.process && ['DIR_MISSING','PI_NOT_FOUND'].includes(result.code ?? '')) researchLaunch.refused();
      return result;
    },
    resumeSession: deps.resumeSession,
    isSessionProcessGone: deps.isSessionProcessGone,
    spawnStrategy: deps.spawnStrategy,
    onSpawnResult: deps.onSpawnResult,
    beforeLaunch: verifyLaunch,
    notifyParent: deps.notifyParent ?? (() => false),
    subscribeReceiptAcks: deps.subscribeReceiptAcks,
    terminateSession: deps.terminateSession,
    sendShutdownHint: deps.sendShutdownHint,
    markManualClose: deps.markManualClose,
    hasPendingUiRequest: deps.hasPendingUiRequest,
    hasPendingPromptRequests: deps.hasPendingPromptRequests,
    hasSubscriber: deps.hasSubscriber,
    autoProvisionSupervisor: deps.autoProvisionSupervisor,
    principalForSession: (session: DashboardSession | undefined) => session?.principalOwner ?? LOCAL_OPERATOR,
    isLocalOperator: (principal: Parameters<typeof isLocalOperator>[0]) => isLocalOperator(principal),
  });

  const autoRetire = deps.terminateSession
    ? createResearchChildAutoRetire({
        listSessions: () => deps.sessionManager.listAll(),
        getSession: (id) => deps.sessionManager.get(id),
        isSessionCompleted: (token) =>
          services.dispatch.isCompleted(token) || services.communication.isCompleted(token),
        completedAt: (token) => {
          const d = services.dispatch.completedAt?.(token) ?? null;
          const c = services.communication.completedAt?.(token) ?? null;
          if (d === null) return c;
          if (c === null) return d;
          return Math.max(d, c);
        },
        isCurrentMainSession: (id) => services.collaboration.isCurrentMainSession?.(id) === true,
        isActivePersistentSupervisor: (id) => services.supervisor.isActivePersistentSupervisor(id),
        hasActiveChildren: (id) =>
          services.dispatch.isWaitingCoordinator(id)
          || services.collaboration.hasActiveChildren?.(id) === true,
        hasOpenRequests: (id) => services.communication.hasOpenRequests?.(id) === true,
        hasReactivatedReservation: (token) =>
          services.collaboration.hasReactivatedReservation?.(token) === true,
        hasPendingUiRequest: (id) => deps.hasPendingUiRequest?.(id) ?? false,
        hasPendingPromptRequests: (id) => deps.hasPendingPromptRequests?.(id) ?? false,
        hasSubscriber: (id) => deps.hasSubscriber?.(id) ?? false,
        sendShutdownHint: (id) => deps.sendShutdownHint?.(id) ?? false,
        terminate: deps.terminateSession,
        markManualClose: deps.markManualClose,
        unregisterIfAlive: deps.unregisterIfAlive,
        settleGraceMs: deps.autoRetireSettleGraceMs,
        shutdownGraceMs: deps.autoRetireShutdownGraceMs,
      })
    : null;

  const unsubscribeEvents = deps.subscribeEvents?.((sessionId, event, meta) => {
    services.onSessionEvent(sessionId, event, meta);
  });
  // Reconcile real registration, queue slots, durable receipts, and finished child retirement through one scheduler.
  const tick = () => {
    void services.tick()
      .catch(() => { /* Persisted jobs remain inspectable. */ })
      .finally(() => { void autoRetire?.sweep().catch(() => {}); });
  };
  const timer = setInterval(tick, 2_000);
  timer.unref?.();
  fastify.addHook("onClose", async () => { unsubscribeEvents?.(); clearInterval(timer); autoRetire?.dispose(); services.dispose(); });
  tick();

  const guarded = { preHandler: deps.networkGuard };
  const actor = (request: FastifyRequest) => ({
    principal: sessionPrincipalOf(request),
    expiresAt: (request as FastifyRequest & { principalExpiresAt?: number | null }).principalExpiresAt ?? null,
  });
  async function handle(reply: FastifyReply, fallback: string, run: () => Promise<unknown>) {
    try { return await run(); }
    catch (error) {
      const failure = error instanceof ResWorkflowError || error instanceof ResearchSessionError || error instanceof ResearchCollaborationError || error instanceof ResearchSupervisorError;
      const code = failure ? error.code : fallback;
      reply.code(failure ? error.statusCode : 503);
      return { success: false, error: code, code };
    }
  }
  const checked = (input: unknown, allowed: string[]): Record<string, unknown> => {
    if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(key => !allowed.includes(key))) {
      throw new ResearchCollaborationError(400, "research-collaboration-request-invalid");
    }
    return input as Record<string, unknown>;
  };

  fastify.get("/api/res-workflow/collaboration", guarded, (request, reply) => handle(reply, "research-collaboration-unavailable", async () => {
    const query = checked(request.query, ["cwd"]);
    const snapshot = await services.collaboration.snapshot(await deps.accessFor(query.cwd as string, { ...actor(request), write: false }));
    return pollResponse(request, reply, snapshot);
  }));

  fastify.post("/api/res-workflow/collaboration", guarded, (request, reply) => handle(reply, "research-collaboration-unavailable", async () => {
    const body = checked(request.body, ["cwd", "action", "expectedRevision", "sessionId", "tenureId", "maxMultiAgents", "maxSubagents", "planId", "taskId", "taskIds", "queueRevision", "text", "requestId"]);
    const identity = actor(request);
    const access = await deps.accessFor(body.cwd as string, { ...identity, write: true });
    return services.collaboration.mutate(access, body, identity);
  }));

  fastify.post("/api/res-workflow/collaboration/native", guarded, (request, reply) => handle(reply, "research-native-admission-unavailable", async () => {
    if (!isGenuinelyLocal(request.ip, request.headers) || !hasLocalCredential(request.headers)) {
      throw new ResearchCollaborationError(403, "research-native-local-credential-required");
    }
    const body = checked(request.body, ["sessionId", "action", "requestId", "attemptId", "role", "model", "task", "leaseToken", "phase", "childSessionId"]);
    const cleanup = body.action === "subagent-release" || (body.action === "subagent-heartbeat" && body.phase === "running");
    const parent = typeof body.sessionId === "string"
      ? deps.sessionManager.get(body.sessionId) ?? (cleanup ? deps.history?.().find(row => row.id === body.sessionId) : undefined)
      : undefined;
    if (!parent || parent.originDeviceId) throw new ResearchCollaborationError(404, "research-collaboration-session-not-found");
    const identity = actor(request);
    const access = await deps.accessFor(parent.cwd, { ...identity, write: true });
    return services.collaboration.native(access, body, identity);
  }));

  async function workerRequest(request:FastifyRequest,route:'communication'|'dispatch') {
    const body=request.body as any;
    const row=typeof body?.sessionId==='string' ? deps.sessionManager.get(body.sessionId) : undefined;
    let nativeSource;
    if (body?.action==='report' || body?.action==='ack' || body?.kind==='request') {
      if (!row || !native) throw new ResearchSessionError(409,'research-request-source-unavailable');
      try { nativeSource=await native.source(row,route,body,request.headers['x-pi-request-id']); }
      catch { throw new ResearchSessionError(409,'research-request-source-unconfirmed'); }
      if (!nativeSource && body.action==='report') throw new ResearchSessionError(409,'research-report-source-required');
    }
    const input={body,...actor(request),nativeSource,requireNativeSource:true};
    return services[route].handle(input);
  }
  fastify.post("/api/res-workflow/communication", guarded, (request, reply) => handle(reply, "research-communication-unavailable",
    () => workerRequest(request,'communication')));
  fastify.post("/api/res-workflow/dispatch", guarded, (request, reply) => handle(reply, "research-dispatch-unavailable",
    () => workerRequest(request,'dispatch')));
  fastify.post("/api/res-workflow/router-decision", { ...guarded, bodyLimit: 32 * 1024 }, (request, reply) =>
    handle(reply, "research-router-unavailable", async () => {
      if (!isGenuinelyLocal(request.ip, request.headers) || !hasLocalCredential(request.headers)) {
        throw new ResearchSessionError(403, "research-router-local-credential-required");
      }
      return services.router.handle({ body: request.body, ...actor(request) });
    }));
  fastify.post("/api/res-workflow/participants/spawn", guarded, (request, reply) => handle(reply, "research-session-unavailable",
    () => services.sessions.create({ body: request.body, ...actor(request) })));

  fastify.get("/api/res-workflow/supervision", guarded, (request, reply) => handle(reply, "research-supervisor-unavailable", async () => {
    const query = checked(request.query, ["cwd"]);
    const access = await deps.accessFor(query.cwd as string, { ...actor(request), write: false });
    return { status: "ok", supervision: services.supervisor.snapshotForScope(access) };
  }));

  fastify.post("/api/res-workflow/supervision/event", { ...guarded, bodyLimit: 64 * 1024 }, (request, reply) =>
    handle(reply, "research-supervisor-unavailable", async () => {
      if (!isGenuinelyLocal(request.ip, request.headers) || !hasLocalCredential(request.headers)) {
        throw new ResearchSupervisorError(403, "research-supervisor-local-credential-required");
      }
      return services.supervisor.handleExtensionEvent({ body: request.body, ...actor(request) });
    }));

  fastify.post("/api/res-workflow/supervision/report-state", { ...guarded, bodyLimit: 64 * 1024 }, (request, reply) =>
    handle(reply, "research-supervisor-unavailable", async () => {
      if (!isGenuinelyLocal(request.ip, request.headers) || !hasLocalCredential(request.headers)) {
        throw new ResearchSupervisorError(403, "research-supervisor-local-credential-required");
      }
      return services.supervisor.handleSupervisorReport({ body: request.body, ...actor(request) });
    }));

  const loadLedger = async () => {
    const root = deps.researchLoopRoot ?? await resolveInstalledResearchLoopRoot();
    return import(pathToFileURL(path.join(root, "src", "ledger.mjs")).href);
  };

  const STATE_FILE_MAX_BYTES = 256 * 1024;
  const readSafeResearchStateText = async (cwd: string): Promise<string | null> => {
    const stateFile = path.join(cwd, ".pi", "research-loop", "state.json");
    try {
      const { text } = await readBoundedRegular(stateFile, STATE_FILE_MAX_BYTES, cwd);
      return text;
    } catch (error: any) {
      if (error?.code === "ENOENT") return null;
      throw new ResearchCollaborationError(409, "research-file-unreadable-or-invalid");
    }
  };

  fastify.get("/api/res-workflow/claims-projection", guarded, (request, reply) =>
    handle(reply, "research-claims-projection-unavailable", async () => {
      const query = checked(request.query, ["cwd"]);
      const access = await deps.accessFor(query.cwd as string, { ...actor(request), write: false });
      await access.revalidate();
      const rawText = await readSafeResearchStateText(access.cwd);
      if (rawText === null) return { status: "ok", state: null, claims: [] };
      const ledger = await loadLedger();
      let projected: Record<string, unknown>;
      try {
        projected = ledger.projectControlledStateForUi(access.cwd, rawText, {
          hostReceiptsDir: receiptsDir,
          readOnly: true,
        });
      } catch {
        throw new ResearchCollaborationError(409, "research-file-unreadable-or-invalid");
      }
      await access.revalidate();
      return { status: "ok", ...projected };
    }));

  fastify.post("/api/res-workflow/publication-confirmations", { ...guarded, bodyLimit: 32 * 1024 }, (request, reply) =>
    handle(reply, "research-publication-confirmation-unavailable", async () => {
      const identity = actor(request);
      const isAuthenticatedHuman = Boolean(identity.principal && !isLocalOperator(identity.principal));
      const isLocalTokenCaller = isGenuinelyLocal(request.ip, request.headers) && hasLocalCredential(request.headers) && isLocalOperator(identity.principal);
      if (!isAuthenticatedHuman && !isLocalTokenCaller) {
        throw new ResearchCollaborationError(403, "research-publication-operator-credential-required");
      }
      // Never accept client-supplied confirmer identity or channel fields.
      const body = checked(request.body, ["cwd", "claimId", "receiptId", "purpose", "target", "expiresAt"]);
      if (typeof body.purpose !== "string" || !body.purpose.trim() || typeof body.target !== "string" || !body.target.trim()) {
        throw new ResearchCollaborationError(400, "research-collaboration-request-invalid");
      }
      const access = await deps.accessFor(body.cwd as string, { ...identity, write: true });
      await access.revalidate();
      const rawText = await readSafeResearchStateText(access.cwd);
      if (rawText === null) throw new ResearchCollaborationError(404, "research-state-not-found");
      let state: any;
      try { state = JSON.parse(rawText); } catch { throw new ResearchCollaborationError(409, "research-file-unreadable-or-invalid"); }
      const ledger = await loadLedger();
      const claimId = String(body.claimId ?? "");
      const claim = (state.claims ?? []).find((c: any) => c.id === claimId);
      if (!claim) throw new ResearchCollaborationError(404, "research-claim-not-found");
      const effective = ledger.evaluateClaimEffectiveState(access.cwd, state, claimId, {
        hostReceiptsDir: receiptsDir,
        verifyFiles: true,
        readOnly: true,
      });
      if (!effective.internallyAccepted || !claim.acceptance?.acceptanceVersion || !claim.evidenceManifest?.manifestDigest) {
        throw new ResearchCollaborationError(409, "research-claim-not-internally-accepted");
      }
      const charterHash = state.charter ? ledger.sha256(state.charter) : null;
      if (!charterHash) throw new ResearchCollaborationError(409, "research-charter-missing");

      const purpose = body.purpose.trim();
      const target = body.target.trim();
      const pendingPayload = (reason: string, diagnostic: string) => {
        reply.code(202);
        return {
          status: "pending_user_confirmation",
          authorized: false,
          reason,
          claimId,
          claimRevision: claim.revision ?? 1,
          manifestDigest: claim.evidenceManifest.manifestDigest,
          acceptanceVersion: claim.acceptance.acceptanceVersion,
          purpose,
          target,
          diagnostics: [diagnostic],
        };
      };

      // Local token, loopback origin, and LOCAL_OPERATOR break-glass are shared with
      // local agents and MUST NEVER substitute for interactive human confirmation.
      if (!isAuthenticatedHuman || hasLocalCredential(request.headers) || typeof deps.verifyHumanPublicationConfirmation !== "function") {
        return pendingPayload(
          "trusted_human_confirmation_required",
          "Local token, loopback origin, or client-supplied confirmer fields cannot substitute for trusted human UI confirmation.",
        );
      }

      const verification = await deps.verifyHumanPublicationConfirmation({
        request,
        principal: identity.principal,
        cwd: access.cwd,
        claimId,
        claimRevision: claim.revision ?? 1,
        manifestDigest: claim.evidenceManifest.manifestDigest,
        acceptanceVersion: claim.acceptance.acceptanceVersion,
        purpose,
        target,
      });
      if (!verification || verification.confirmed !== true) {
        return pendingPayload(
          typeof verification?.reason === "string" && verification.reason.trim()
            ? verification.reason.trim()
            : "trusted_human_confirmation_required",
          "Trusted human UI/operator confirmation has not been completed for this claim and publication scope.",
        );
      }

      // Derive confirmer identity strictly from server-trusted principal context.
      const serverConfirmedBy = `${identity.principal!.iss}:${identity.principal!.sub}`;
      await access.revalidate();
      // The confirmation dialog may outlive the claim, charter or evidence bytes.
      const currentText = await readSafeResearchStateText(access.cwd);
      if (currentText !== rawText || !ledger.evaluateClaimEffectiveState(access.cwd, JSON.parse(currentText), claimId, {
        hostReceiptsDir:receiptsDir, verifyFiles:true, readOnly:true,
      }).internallyAccepted) throw new ResearchCollaborationError(409,'research-confirmation-snapshot-changed');
      const receipt = services.receipts.recordPublicationConfirmationReceipt({
        cwd: access.cwd,
        charterHash,
        receiptId: typeof body.receiptId === "string" && body.receiptId.trim() ? body.receiptId.trim() : `pub-conf-${Date.now()}`,
        claimId,
        claimRevision: claim.revision ?? 1,
        manifestDigest: claim.evidenceManifest.manifestDigest,
        acceptanceVersion: claim.acceptance.acceptanceVersion,
        purpose,
        target,
        confirmedBy: serverConfirmedBy,
        channel: typeof verification.channel === "string" && verification.channel.trim()
          ? verification.channel.trim()
          : "trusted-human-ui",
        expiresAt: typeof body.expiresAt === "string" ? body.expiresAt : null,
      });
      return { status: "ok", receipt };
    }));

  fastify.post("/api/res-workflow/publication-revocations", { ...guarded, bodyLimit: 16 * 1024 }, (request, reply) =>
    handle(reply, "research-publication-revocation-unavailable", async () => {
      const identity = actor(request);
      const isAuthenticatedHuman = Boolean(identity.principal && !isLocalOperator(identity.principal));
      const isLocalTokenCaller = isGenuinelyLocal(request.ip, request.headers) && hasLocalCredential(request.headers) && isLocalOperator(identity.principal);
      if (!isAuthenticatedHuman && !isLocalTokenCaller) {
        throw new ResearchCollaborationError(403, "research-publication-operator-credential-required");
      }
      const body = checked(request.body, ["cwd", "authorizationId", "acceptanceVersion", "confirmationReceiptId", "reason"]);
      const access = await deps.accessFor(body.cwd as string, { ...identity, write: true });
      await access.revalidate();
      const revocation = services.receipts.revokePublication({
        cwd: access.cwd,
        authorizationId: body.authorizationId ?? null,
        acceptanceVersion: body.acceptanceVersion ?? null,
        confirmationReceiptId: body.confirmationReceiptId ?? null,
        reason: body.reason,
      });
      return { status: "ok", revocation };
    }));

  return services.collaboration;
}
