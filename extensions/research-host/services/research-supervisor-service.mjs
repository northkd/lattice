/**
 * Tenure-persistent, cross-plan Research Mainline & Progress Supervisor service.
 *
 * Key invariants:
 * - Default-on for adopted workspaces with an active tenure; one persistent
 *   `research-mainline-supervisor` session per tenure across Plan 1..Plan N.
 * - Retire on tenure change or detach; rotate in place on confirmed charter change.
 * - Exempt from Multi-Agent concurrency slots and child auto-retirement.
 * - Hot-resident during active work, idle cold-hibernation (`--session` resume)
 *   to protect host RAM, plus periodic re-check timers for external waits (HPC).
 * - High-frequency decision-layer oversight (new Plan dispatch, task receipts,
 *   periodic in-flight checks, user prompts, turn_settled Objective Action Diff).
 * - Dialogue-first stall diagnosis with 3-round lip-service auto-fuse (never
 *   reflexively triggers `ask_user`) and mutual exclusion with `pi-goal-hermes`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { SUPERVISOR_ROLE, researchProvenanceOf, isPersistentSupervisorProvenance } from './research-session-service.mjs';

export const SUPERVISOR_SCHEMA = 'pi-research-supervisor.v1';
export const SUPERVISOR_STATUSES = Object.freeze([
  'provisioning', 'monitoring', 'standby', 'hibernated',
  'waiting_external', 'escalated', 'stalled', 'retired', 'disabled',
]);
export const SUPERVISOR_DIAGNOSIS_CATEGORIES = Object.freeze([
  'ON_TRACK', 'GOAL_COMPLETED', 'SELF_STOPPED', 'RESOURCE_EXTERNAL_WAIT',
  'RESOURCE_HARD_BLOCK', 'CHARTER_DRIFT_BY_USER', 'METHOD_DEADLOCK',
  'CAPABILITY_REPLAN', 'MAIN_ASSERTED_COMPLETE', 'LIP_SERVICE_STALL',
]);

const DEFAULT_IDLE_HIBERNATE_MS = Number(process.env.PI_SUPERVISOR_IDLE_HIBERNATE_MS) || 30 * 60_000;
const DEFAULT_EXTERNAL_WAIT_HIBERNATE_MS = Number(process.env.PI_SUPERVISOR_EXTERNAL_HIBERNATE_MS) || 2 * 60_000;
const DEFAULT_PERIODIC_CHECK_MS = Number(process.env.PI_SUPERVISOR_PERIODIC_CHECK_MS) || 6 * 60_000;
const DEFAULT_EXTERNAL_WAIT_MINUTES = 20;
const MIN_EXTERNAL_WAIT_MINUTES = 5;
const MAX_EXTERNAL_WAIT_MINUTES = 60;
const SPAWN_RETRY_COOLDOWN_MS = 30_000;
const DELIVERY_RETRY_MS = 30_000;
const MAX_PENDING_EVENTS = 16;
const MAX_HISTORY_ITEMS = 20;
const MAX_STALL_ROUNDS = 3;

const LIVE_STATUSES = new Set(['active', 'idle', 'streaming']);
const ENDED_STATUSES = new Set(['ended', 'closed', 'archived']);
const ID = /^[A-Za-z0-9_-]{1,128}$/;

const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
const copy = value => structuredClone(value);
const sha = value => createHash('sha256').update(value).digest('hex');
const localOwner = value => {
  try {
    const [iss, sub] = JSON.parse(value);
    return (iss === 'host' && sub === 'inert-operator') || (iss === 'urn:pi-dashboard:local-operator' && sub === 'local-operator');
  } catch { return false; }
};
const normalizedOwner = value => localOwner(value) ? '["host","inert-operator"]' : value;
const scopeKey = input => sha(JSON.stringify([input.cwd, normalizedOwner(input.ownerKey)]));
const safeStr = (value, max = 2000) => typeof value === 'string' ? value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').slice(0, max) : '';

export class ResearchSupervisorError extends Error {
  constructor(statusCode, code) {
    super(code);
    this.name = 'ResearchSupervisorError';
    this.statusCode = statusCode;
    this.code = code;
  }
}
const fail = (statusCode, code) => { throw new ResearchSupervisorError(statusCode, code); };

export function createResearchSupervisorStore(directory) {
  function root() {
    const resolved = path.resolve(directory);
    let cursor = path.parse(resolved).root;
    for (const part of resolved.slice(cursor.length).split(path.sep)) {
      cursor = path.join(cursor, part);
      if (!fs.existsSync(cursor)) fs.mkdirSync(cursor, { mode: 0o700 });
      const stat = fs.lstatSync(cursor);
      if (!stat.isDirectory() || stat.isSymbolicLink()) fail(503, 'research-supervisor-store-unsafe');
    }
    fs.chmodSync(resolved, 0o700);
    return resolved;
  }
  return {
    readAll() {
      const dir = root();
      return fs.readdirSync(dir).filter(name => /^[a-f0-9]{64}\.json$/.test(name)).map(name => {
        const file = path.join(dir, name);
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4 * 1024 * 1024) fail(503, 'research-supervisor-store-unsafe');
        let row;
        try { row = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { fail(503, 'research-supervisor-store-invalid'); }
        if (!object(row) || row.schema !== SUPERVISOR_SCHEMA || typeof row.cwd !== 'string' || typeof row.ownerKey !== 'string' || !object(row.tenures) || `${scopeKey(row)}.json` !== name) {
          fail(503, 'research-supervisor-store-invalid');
        }
        return row;
      });
    },
    write(row) {
      const dir = root();
      const file = path.join(dir, `${scopeKey(row)}.json`);
      const temporary = `${file}.tmp`;
      for (const candidate of [file, temporary]) {
        if (fs.existsSync(candidate) && fs.lstatSync(candidate).isSymbolicLink()) fail(503, 'research-supervisor-store-unsafe');
      }
      const data = JSON.stringify(row);
      if (Buffer.byteLength(data) > 4 * 1024 * 1024) fail(503, 'research-supervisor-store-capacity');
      const fd = fs.openSync(temporary, 'w', 0o600);
      try { fs.fchmodSync(fd, 0o600); fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(temporary, file);
      const parent = fs.openSync(dir, 'r');
      try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
    },
  };
}

function buildInitialSupervisorTask(tenureId, mainSessionId, previous) {
  return [
    `Maintain continuous cross-plan mainline & progress supervision for Main Agent ${mainSessionId} (tenure ${tenureId}).`,
    ...(previous ? [
      `A new charter was confirmed. Review the gap since ${previous.lastCheckAt ?? 'the prior assignment'} once at startup. Compare decisions, evidence and ongoing work (including external jobs) with the current charter. Prior assessments are historical, not current approval.`,
      'After this review, call mainline_supervision action="report_state" with evidence paths and begin summary with [charter_rebind_catchup]. If evidence is missing, report the gap without this prefix.',
    ] : []),
    'Monitor state.json 《目标与约束》, stage rules, active Plans/dispatchers, user prompts, and Objective Action Diffs.',
    'Prioritize communication with the Main Agent and Plan dispatchers; inquire directly with suspicious leaf agents first and escalate ONLY to the Main Agent for final decisions.',
    'Diagnose stalls via dialogue BEFORE ever suggesting ask_user; enforce commitment-receipt checks on zero-progress/lip-service turns; audit constraints under full-access (Policy A for stale charter clauses); apply 4-step Assumption Audit & Reframing for tunnel vision; trigger Deep Re-Plan on ultra-hard bottlenecks.',
  ].join(' ');
}

function defaultTenureRecord(tenureId, mainSessionId, nowIso) {
  return {
    tenureId,
    mainSessionId,
    supervisorSessionId: null,
    supervisorSessionFile: null,
    spawnToken: null,
    requestId: `supervisor-${tenureId}`,
    status: 'provisioning',
    createdAt: nowIso,
    updatedAt: nowIso,
    lastEventAt: nowIso,
    lastWakeAt: null,
    lastCheckAt: null,
    lastHibernatedAt: null,
    nextExternalCheckAt: null,
    externalWaitReason: null,
    externalCheckIntervalMs: DEFAULT_EXTERNAL_WAIT_MINUTES * 60_000,
    activeGoalHermes: false,
    lastUserPromptAt: null,
    lastUserPromptExcerpt: null,
    lastSubstantiveProgressAt: null,
    stallTracker: {
      stallKey: null,
      consecutiveNoProgressRounds: 0,
      fused: false,
      fusedReason: null,
      lastProbeAt: null,
      lastActionDiff: null,
    },
    diagnosis: null,
    pendingEvents: [],
    history: [],
    lastDeliveryPromptId: null,
    lastDeliverySentAt: null,
  };
}

function formatEventBundle(record, events) {
  const lines = [
    `[mainline-supervisor-wakeup tenure=${record.tenureId} main=${record.mainSessionId}]`,
    'You are receiving structured Harness supervision events. Inspect current state (research_dispatch action="status", .pi/research-loop/state.json, progress docs) as needed, act per the Persistent Supervisor Protocol, and ALWAYS record your updated assessment via mainline_supervision action="report_state".',
  ];
  if (record.diagnosis?.category) {
    lines.push(`Last recorded diagnosis: ${record.diagnosis.category} (${record.diagnosis.updatedAt}) — ${record.diagnosis.summary}`);
  }
  if (record.history?.length) {
    const recent = record.history.slice(-4).map(h => `- [${h.at}] ${h.category}: ${h.summary}`);
    lines.push('Recent cross-plan supervision memory (historical; recheck against current charter):', ...recent);
  }
  const header = lines.join('\n');
  const ids = new Set();
  let text = header;
  let body = '';
  for (const ev of events) {
    const entry = `\n--- EVENT ${ev.kind} (${ev.at}) ---\n${JSON.stringify(ev.data).slice(0, 1800)}`;
    const candidate = `${header}\nEvents (${ids.size + 1}):${body}${entry}`;
    if (candidate.length > 7500) break;
    ids.add(ev.id);
    body += entry;
    text = candidate;
  }
  return { text, ids };
}

export function createResearchSupervisorService(deps) {
  const now = deps.now ?? (() => new Date());
  const mint = deps.mintId ?? randomUUID;
  const idleHibernateMs = deps.idleHibernateMs ?? DEFAULT_IDLE_HIBERNATE_MS;
  const externalWaitHibernateMs = deps.externalWaitHibernateMs ?? DEFAULT_EXTERNAL_WAIT_HIBERNATE_MS;
  const periodicCheckMs = deps.periodicCheckMs ?? DEFAULT_PERIODIC_CHECK_MS;
  const autoProvision = deps.autoProvision !== false;

  const states = new Map((deps.store?.readAll() ?? []).map(row => [scopeKey(row), copy(row)]));
  const inFlightProvision = new Map();
  const inFlightWake = new Map();
  // Only the actual no-start response may clear a durable intent after a failed store write.
  const refusedWakes = new WeakMap();
  const delivering = new WeakSet();
  const nextBindingCheck = new WeakMap();
  const inFlightHibernate = new Set();
  const lastProvisionFailureAt = new Map();
  let disposed = false;

  const at = () => now().toISOString();
  const nowMs = () => now().getTime();
  const freshState = scope => ({
    schema: SUPERVISOR_SCHEMA,
    cwd: scope.cwd,
    ownerKey: normalizedOwner(scope.ownerKey),
    revision: 0,
    enabled: true,
    tenures: {},
    updatedAt: at(),
  });
  const getState = scope => states.get(scopeKey(scope)) ?? null;
  const ensureState = scope => {
    const key = scopeKey(scope);
    let state = states.get(key);
    if (!state) {
      state = freshState(scope);
      states.set(key, state);
    }
    return state;
  };
  const saveState = state => {
    // Keep one live object per scope. Async handlers fence writes by record identity;
    // the store still receives an isolated snapshot.
    const revision = (state.revision ?? 0) + 1, updatedAt = at();
    deps.store?.write(copy({ ...state, revision, updatedAt }));
    Object.assign(state, { revision, updatedAt });
    return state;
  };

  function saveWake(state, record, launchId) {
    const next = { ...record };
    if (launchId) next.wakeLaunchId = launchId;
    else { delete next.wakeLaunchId; delete next.refusedWakeId; }
    const draft = saveState({ ...state, tenures:{ ...state.tenures, [record.tenureId]:next } });
    if (launchId) record.wakeLaunchId = launchId;
    else { delete record.wakeLaunchId; delete record.refusedWakeId; }
    Object.assign(state,{revision:draft.revision,updatedAt:draft.updatedAt});
  }

  function isCurrent(state, record) {
    return autoProvision && belongsToCurrentTenure(state, record);
  }

  function belongsToCurrentTenure(state, record) {
    if (disposed || !record || state.enabled === false || state.tenures[record.tenureId] !== record
        || ['retired', 'disabled'].includes(record.status)) return false;
    const tenure = findCurrentTenureForScope(state);
    return tenure?.tenureId === record.tenureId && tenure.mainSessionId === record.mainSessionId && tenure.adopted !== false;
  }

  function allKnownSessions() {
    const live = deps.listSessions?.() ?? [];
    const hist = deps.history?.() ?? [];
    const seen = new Set();
    const out = [];
    for (const row of [...live, ...hist]) {
      if (!row?.id || seen.has(row.id)) continue;
      seen.add(row.id);
      out.push(row);
    }
    return out;
  }

  function matchesSupervisor(row, record, cwd, exitOnly = false) {
    const p = researchProvenanceOf(row);
    return (exitOnly || row?.nativeRegistrationConfirmed !== false) && isPersistentSupervisorProvenance(p)
      && p.readOnly === true && !p.tasks && p.workflowCwd === cwd && row.cwd === cwd
      && p.parentSessionId === record.mainSessionId && p.tenureId === record.tenureId
      && p.requestId === record.requestId && (!record.spawnToken || p.spawnToken === record.spawnToken)
      && (!record.adoptionId || p.adoptionId === record.adoptionId)
      && (!record.charterHash || p.charterHash === record.charterHash);
  }

  function findSupervisorSession(record, cwd) {
    const rows = allKnownSessions().filter(row => matchesSupervisor(row, record, cwd));
    return rows.find(row => row.id === record.supervisorSessionId) ?? rows[0] ?? null;
  }

  function syncSessionIdentity(state, record) {
    const found = findSupervisorSession(record, state.cwd);
    if (!found) return null;
    let changed = false;
    if (record.supervisorSessionId !== found.id) { record.supervisorSessionId = found.id; changed = true; }
    if (found.sessionFile && record.supervisorSessionFile !== found.sessionFile) { record.supervisorSessionFile = found.sessionFile; changed = true; }
    const p = researchProvenanceOf(found);
    if (p?.spawnToken && record.spawnToken !== p.spawnToken) { record.spawnToken = p.spawnToken; changed = true; }
    if (LIVE_STATUSES.has(found.status) && record.status === 'provisioning') {
      record.status = record.pendingEvents.length ? 'monitoring' : 'standby';
      changed = true;
    }
    if (LIVE_STATUSES.has(found.status) && record.status === 'hibernated') {
      record.status = record.pendingEvents.length ? 'monitoring' : 'standby';
      changed = true;
    }
    if (changed) {
      record.updatedAt = at();
      saveState(state);
    }
    return found;
  }

  function isSupervisorLive(session) {
    if (!session || !LIVE_STATUSES.has(session.status)) return false;
    if (deps.isSessionProcessGone?.(session.id)) return false;
    return true;
  }

  function isSupervisorIdleForHibernation(session) {
    if (!session || !isSupervisorLive(session)) return false;
    if (session.status !== 'idle' && session.status !== 'active') return false;
    if (session.currentTool != null || session.compacting === true) return false;
    if ((session.pendingQueues?.steering?.length ?? 0) > 0) return false;
    if ((session.pendingQueues?.followUp?.length ?? 0) > 0) return false;
    if (deps.hasPendingUiRequest?.(session.id)) return false;
    if (deps.hasPendingPromptRequests?.(session.id)) return false;
    if (deps.hasSubscriber?.(session.id)) return false;
    if (deps.hasOpenRequests?.(session.id)) return false;
    return true;
  }

  function locateRecordBySessionId(sessionId) {
    if (!sessionId) return null;
    for (const state of states.values()) {
      for (const record of Object.values(state.tenures)) {
        if (record.supervisorSessionId === sessionId) return { state, record };
      }
    }
    return null;
  }

  function isActivePersistentSupervisor(sessionId) {
    const hit = locateRecordBySessionId(sessionId);
    return !!hit && isCurrent(hit.state, hit.record) && !hit.record.bindingPending && !!hit.record.charterHash
      && findSupervisorSession(hit.record, hit.state.cwd)?.id === sessionId;
  }

  function isHibernatedSupervisor(sessionId) {
    const hit = locateRecordBySessionId(sessionId);
    if (!hit) return false;
    const { record } = hit;
    if (!isCurrent(hit.state, record) || record.bindingPending) return false;
    if (record.status === 'hibernated') return true;
    const row = deps.getSession?.(sessionId);
    if (!row || ENDED_STATUSES.has(row.status) || deps.isSessionProcessGone?.(sessionId)) {
      return !!record.supervisorSessionFile;
    }
    return false;
  }

  function enqueueEvent(state, record, kind, data, { wake = true } = {}) {
    if (record.status === 'retired' || state.enabled === false) return false;
    const event = { id: `sup-ev-${mint().slice(0, 12)}`, kind, at: at(), data };
    const inFlight = new Set(record.delivery?.ids ?? []);
    const queued = record.pendingEvents ?? [];
    record.pendingEvents = [
      ...queued.filter(item => inFlight.has(item.id)),
      ...[...queued.filter(item => !inFlight.has(item.id)), event].slice(-MAX_PENDING_EVENTS),
    ];
    record.lastEventAt = event.at;
    record.updatedAt = event.at;
    if (wake && record.status !== 'hibernated' && record.status !== 'provisioning' && record.status !== 'stalled') {
      record.status = 'monitoring';
    }
    saveState(state);
    return true;
  }

  function resetStallTracker(record, { clearCompletedDiagnosis = false } = {}) {
    record.stallTracker = {
      ...(record.stallTracker ?? {}),
      stallKey: null,
      consecutiveNoProgressRounds: 0,
      fused: false,
      fusedReason: null,
      lastProbeAt: null,
    };
    if (record.status === 'stalled') record.status = 'standby';
    if (clearCompletedDiagnosis && record.diagnosis && ['GOAL_COMPLETED', 'MAIN_ASSERTED_COMPLETE', 'LIP_SERVICE_STALL'].includes(record.diagnosis.category)) {
      record.diagnosis = null;
    }
  }

  async function ensureForTenure(scope, { force = true } = {}) {
    const { cwd, ownerKey, tenureId, mainSessionId } = scope;
    if (disposed || !autoProvision || !cwd || !ownerKey || !tenureId || !mainSessionId) return null;
    const state = ensureState(scope);
    if (state.enabled === false) return null;
    const record = state.tenures[tenureId] ??= defaultTenureRecord(tenureId, mainSessionId, at());
    if (!isCurrent(state, record)) return null;
    const key = `${scopeKey(state)}:${tenureId}`;
    if (inFlightProvision.has(key)) return inFlightProvision.get(key);
    if ((record.bindingPending || !force) && nowMs() < nextBindingCheck.get(record)) {
      if (record.bindingPending) return null;
      if (record.status === 'provisioning') syncSessionIdentity(state, record);
      return record;
    }
    const promise = reconcileBinding(state, record, key).finally(() => inFlightProvision.delete(key));
    inFlightProvision.set(key, promise);
    return promise;
  }

  async function authorizeMain(state, mainSessionId, principal) {
    if (!LIVE_STATUSES.has(deps.getSession?.(mainSessionId)?.status)) return null;
    try {
      const verified = await deps.authorize({ sessionId: mainSessionId, principal, expiresAt: null });
      if (scopeKey(verified) === scopeKey(state) && LIVE_STATUSES.has(deps.getSession?.(mainSessionId)?.status)) return verified;
    } catch { /* An unconfirmed charter is not authority to rotate or resume. */ }
    return null;
  }

  async function reconcileBinding(state, record, key) {
    const { tenureId, mainSessionId } = record;
    const main = deps.getSession?.(mainSessionId);
    const principal = main ? deps.principalForSession?.(main) ?? main.principalOwner ?? null : null;
    const verified = await authorizeMain(state, mainSessionId, principal);
    if (!isCurrent(state, record)) return null;
    const tenure = findCurrentTenureForScope(state);
    const existing = findSupervisorSession(record, state.cwd);
    const prior = researchProvenanceOf(existing);
    const adoptionId = record.adoptionId ?? prior?.adoptionId ?? tenure.adoptionId;
    const oldHash = record.charterHash ?? prior?.charterHash;
    if (!verified || verified.adoptionId !== adoptionId
        || (tenure.adoptionId && tenure.adoptionId !== adoptionId) || (prior && prior.adoptionId !== adoptionId)
        || (!oldHash && (record.supervisorSessionId || record.spawnToken || record.supervisorSessionFile))) {
      nextBindingCheck.set(record, nowMs() + SPAWN_RETRY_COOLDOWN_MS);
      if (!record.bindingPending) { record.bindingPending = true; saveState(state); }
      return null;
    }

    const { charterHash } = verified;
    if (oldHash && oldHash !== charterHash) {
      // Fence the old generation before any await. The stable request survives a
      // restart, even if a later charter reverts to an earlier hash.
      const next = defaultTenureRecord(tenureId, mainSessionId, at());
      next.requestId = `supervisor-${mint()}`;
      next.previous = { charterHash: oldHash, sessionId: existing?.id ?? record.supervisorSessionId, lastCheckAt: record.lastCheckAt };
      next.catchupPending = true;
      next.history = record.history;
      next.pendingEvents = record.pendingEvents;
      next.activeGoalHermes = record.activeGoalHermes;
      next.adoptionId = adoptionId;
      next.charterHash = charterHash;
      state.tenures[tenureId] = record = next;
      saveState(state);
      lastProvisionFailureAt.delete(key);
      if (existing) await retireSupervisorProcess(existing.id);
      if (!isCurrent(state, record)) return null;
    } else if (!record.charterHash || !record.adoptionId || record.bindingPending) {
      Object.assign(record, { adoptionId, charterHash, bindingPending: false });
      saveState(state);
    }
    nextBindingCheck.set(record, nowMs() + SPAWN_RETRY_COOLDOWN_MS);
    if (syncSessionIdentity(state, record)) return record;
    if (record.spawnToken || record.supervisorSessionId) return record; // registration pending
    if (nowMs() - lastProvisionFailureAt.get(key) < SPAWN_RETRY_COOLDOWN_MS) return null;
    try {
      const receipt = await deps.createSession({
        body: {
          parentSessionId: mainSessionId, role: SUPERVISOR_ROLE, stage: '2-experiment', readOnly: true,
          requestId: record.requestId, task: buildInitialSupervisorTask(tenureId, mainSessionId, record.previous),
        },
        expectedSupervisorScope: { cwd: state.cwd, ownerKey: verified.ownerKey, tenureId, adoptionId, charterHash },
        principal, expiresAt: null,
      });
      // A launch can outlast the proof used for admission. Don't let callers
      // waiting on this promise deliver under an intermediate charter.
      const fresh = isCurrent(state, record) ? await authorizeMain(state, mainSessionId, principal) : null;
      if (!isCurrent(state, record)) {
        if (!disposed && receipt?.sessionId) await retireSupervisorProcess(receipt.sessionId);
        return null;
      }
      if (receipt?.spawnToken) record.spawnToken = receipt.spawnToken;
      record.updatedAt = at();
      record.bindingPending = fresh?.adoptionId !== adoptionId || fresh?.charterHash !== charterHash;
      saveState(state);
      lastProvisionFailureAt.delete(key);
      if (record.bindingPending) {
        if (fresh?.adoptionId === adoptionId) nextBindingCheck.delete(record);
        else nextBindingCheck.set(record, nowMs() + SPAWN_RETRY_COOLDOWN_MS);
        return null;
      }
      syncSessionIdentity(state, record);
      return record;
    } catch {
      lastProvisionFailureAt.set(key, nowMs());
      return null;
    }
  }

  async function retireSupervisorProcess(sessionId) {
    if (!sessionId) return;
    const row = deps.getSession?.(sessionId);
    if (!row || ENDED_STATUSES.has(row.status)) return;
    try { deps.markManualClose?.(sessionId); } catch { /* best-effort */ }
    try { deps.sendShutdownHint?.(sessionId); } catch { /* best-effort */ }
    if (deps.terminateSession) {
      try { await deps.terminateSession(sessionId, { graceMs: 2500, verifyIdentity: true, stampManualClose: true }); }
      catch { /* best-effort */ }
    }
  }

  async function onTenureChanged({ cwd, ownerKey, previousTenureId, nextTenureId, nextMainSessionId }) {
    if (disposed || !cwd || !ownerKey) return;
    const state = ensureState({ cwd, ownerKey });
    if (previousTenureId && state.tenures[previousTenureId]) {
      const prev = state.tenures[previousTenureId];
      const supId = findSupervisorSession(prev, cwd)?.id ?? null;
      prev.status = 'retired';
      prev.pendingEvents = [];
      prev.nextExternalCheckAt = null;
      prev.updatedAt = at();
      saveState(state);
      if (supId) await retireSupervisorProcess(supId);
    }
    if (nextTenureId && nextMainSessionId && state.enabled !== false) {
      await ensureForTenure({ cwd, ownerKey, tenureId: nextTenureId, mainSessionId: nextMainSessionId });
    }
  }

  async function wakeSupervisor(sessionId, _reason = 'event') {
    if (disposed || !sessionId) return false;
    const hit = locateRecordBySessionId(sessionId);
    if (!hit) return false;
    const { state, record } = hit;
    if (!isCurrent(state, record)) return false;
    const current = await ensureForTenure(findCurrentTenureForScope(state));
    if (current !== record || !isCurrent(state, record)) return false;
    const raw = deps.getSession?.(sessionId);
    const exitOnly = raw?.id === sessionId && raw.nativeRegistrationConfirmed === false && raw.launchId
      && raw.workerExit?.launchId === raw.launchId && !raw.pid && !raw.live && !raw.dataUnavailable
      && matchesSupervisor(raw,record,state.cwd,true);
    const session = exitOnly ? raw : syncSessionIdentity(state, record);
    if (session?.id !== sessionId || session.sessionFile !== record.supervisorSessionFile) return false;
    if (record.wakeLaunchId && (record.refusedWakeId === record.wakeLaunchId || refusedWakes.get(record) === record.wakeLaunchId)) {
      try { saveWake(state,record); } catch { return false; }
      refusedWakes.delete(record);
    }
    if (record.wakeLaunchId) {
      if (session.launchId !== record.wakeLaunchId) return false;
      if (session.workerExit?.launchId === record.wakeLaunchId && !session.live && !session.pid) {
        saveWake(state, record); return false;
      }
      if (!session.live || !session.nativeRegistrationConfirmed) return false;
      saveWake(state, record);
    }
    if (!exitOnly && isSupervisorLive(session)) return true;
    if (!deps.resumeSession || !record.supervisorSessionFile) return false;
    if (inFlightWake.has(sessionId)) return inFlightWake.get(sessionId);
    const promise = (async () => {
      // Install the map entry before even a synchronous refusal runs finally.
      await Promise.resolve();
      try {
        if (!isCurrent(state, record) || disposed) return false;
        const launchId = randomUUID();
        if (session.launchId) {
          if (session.workerExit?.launchId !== session.launchId || session.live || session.pid) return false;
          saveWake(state, record, launchId);
        }
        const resumed = await deps.resumeSession(session, { spawnToken: record.spawnToken, launchId });
        if (record.wakeLaunchId === launchId && resumed?.success === false && resumed.notStarted === true) {
          refusedWakes.set(record,launchId);
          // Journal the definite refusal before clearing its launch reservation.
          const refused = { ...record, refusedWakeId:launchId };
          const journal = saveState({ ...state, tenures:{ ...state.tenures, [record.tenureId]:refused } });
          record.refusedWakeId = launchId;
          Object.assign(state,{revision:journal.revision,updatedAt:journal.updatedAt});
          saveWake(state, record);
          refusedWakes.delete(record);
          return false;
        }
        if (record.wakeLaunchId && resumed?.success === true) {
          const current = findSupervisorSession(record, state.cwd);
          if (current?.launchId !== launchId || !current.live || !current.nativeRegistrationConfirmed) return false;
          saveWake(state, record);
        }
        if (resumed?.success === true) {
          if (!isCurrent(state, record) || record.supervisorSessionId !== sessionId) {
            if (!disposed) await retireSupervisorProcess(sessionId);
            return false;
          }
          record.status = 'monitoring';
          record.lastWakeAt = at();
          record.updatedAt = record.lastWakeAt;
          saveState(state);
          return true;
        }
        return false;
      } catch {
        return false;
      } finally {
        inFlightWake.delete(sessionId);
      }
    })();
    inFlightWake.set(sessionId, promise);
    return promise;
  }

  // Call immediately after ensureForTenure. A stalled transport for a retired
  // generation must not block delivery to its replacement.
  async function deliverPendingForRecord(state, record) {
    if (!isCurrent(state, record) || record.bindingPending || !record.pendingEvents?.length || !deps.notifyParent) return;
    if (delivering.has(record)) return;
    delivering.add(record);
    try {
      const session = syncSessionIdentity(state, record);
      if (!session) {
        if (record.supervisorSessionId) await wakeSupervisor(record.supervisorSessionId, 'pending-exit');
        return;
      }
      if (record.wakeLaunchId || !isSupervisorLive(session)) {
        await wakeSupervisor(session.id, 'pending-events');
        return;
      }
      if (record.lastDeliverySentAt && nowMs() - Date.parse(record.lastDeliverySentAt) < DELIVERY_RETRY_MS) return;
      // Persist the exact payload before send: a synchronous ACK or a restart
      // must not lose events or change the body associated with this prompt ID.
      let delivery = record.delivery;
      if (delivery?.sessionId !== session.id) {
        const { text, ids } = formatEventBundle(record, record.pendingEvents);
        if (!ids.size) return;
        const promptId = `research-supervisor-ev-${sha(JSON.stringify([record.requestId, session.id, ...ids])).slice(0, 32)}`;
        delivery = { sessionId: session.id, ids: [...ids], promptId, text: `[mainline-supervisor-wakeup ${promptId}]\n${text}` };
      }
      const { text, promptId } = delivery;
      const timestamp = at();
      const next = { ...record, delivery, lastDeliveryPromptId: promptId, lastDeliverySentAt: timestamp, updatedAt: timestamp };
      const draft = { ...state, tenures: { ...state.tenures, [record.tenureId]: next } };
      saveState(draft);
      Object.assign(state, { revision: draft.revision, updatedAt: draft.updatedAt });
      Object.assign(record, next);
      await deps.notifyParent(session.id, text, promptId);
    } finally {
      delivering.delete(record);
    }
  }

  async function maybeHibernateRecord(state, record) {
    if (disposed || !record.supervisorSessionId || inFlightHibernate.has(record.supervisorSessionId)) return;
    if (['provisioning', 'hibernated', 'retired', 'disabled'].includes(record.status)) return;
    // Wait for the first assessment, but allow sleep after a missing-evidence
    // report. The outstanding review persists across resume.
    if (autoProvision && (record.pendingEvents?.length > 0 || record.bindingPending || (record.catchupPending && !record.lastCheckAt))) return;

    const session = deps.getSession?.(record.supervisorSessionId);
    if (!isSupervisorIdleForHibernation(session) || !matchesSupervisor(session, record, state.cwd)) return;
    if (!record.supervisorSessionFile || session.sessionFile !== record.supervisorSessionFile) return;

    const lastActivityMs = Math.max(
      Date.parse(record.lastEventAt ?? 0) || 0,
      Date.parse(record.lastWakeAt ?? 0) || 0,
      Date.parse(record.lastCheckAt ?? 0) || 0,
      Date.parse(record.createdAt ?? 0) || 0,
    );
    const idleForMs = nowMs() - lastActivityMs;

    let shouldHibernate = false;
    if (record.status === 'waiting_external' && record.nextExternalCheckAt) {
      const remainingMs = Date.parse(record.nextExternalCheckAt) - nowMs();
      if (remainingMs > 3 * 60_000 && idleForMs >= externalWaitHibernateMs) shouldHibernate = true;
    } else if (idleForMs >= idleHibernateMs) {
      shouldHibernate = true;
    }
    if (!shouldHibernate) return;

    const supId = session.id;
    inFlightHibernate.add(supId);
    try {
      await retireSupervisorProcess(supId);
      if (!belongsToCurrentTenure(state, record) || record.supervisorSessionId !== supId) return;
      record.status = 'hibernated';
      record.lastHibernatedAt = at();
      record.updatedAt = record.lastHibernatedAt;
      saveState(state);
    } finally {
      inFlightHibernate.delete(supId);
    }
  }

  function findCurrentTenureForScope(scope) {
    const active = deps.listActiveTenures?.() ?? [];
    const key = scopeKey(scope);
    return active.find(t => scopeKey(t) === key) ?? null;
  }

  function onPlanDispatched({ scope, plan, parentSessionId, parentRole }) {
    if (disposed || !autoProvision || !scope?.cwd || !scope?.ownerKey || !plan?.tenureId) return;
    const state = ensureState(scope);
    if (state.enabled === false) return;
    const tenure = findCurrentTenureForScope(scope);
    if (tenure?.tenureId !== plan.tenureId) return;
    const mainSessionId = tenure.mainSessionId;
    const record = state.tenures[plan.tenureId] ?? (state.tenures[plan.tenureId] = defaultTenureRecord(plan.tenureId, mainSessionId, at()));
    resetStallTracker(record, { clearCompletedDiagnosis: true });
    record.lastSubstantiveProgressAt = at();
    enqueueEvent(state, record, 'plan_dispatched', {
      planId: plan.id,
      clientPlanId: plan.clientPlanId ?? null,
      parentSessionId,
      parentRole: parentRole ?? (parentSessionId === mainSessionId ? 'main' : 'coordinator'),
      tasks: (plan.tasks ?? []).slice(0, 16).map(t => ({
        id: t.id, role: t.role, stage: t.stage, status: t.status,
        task: safeStr(t.task, 240), dependsOn: t.dependsOn ?? [],
      })),
    });
  }

  function onTaskReceipt({ scope, plan, task, status, summary }) {
    if (disposed || !autoProvision || !scope?.cwd || !scope?.ownerKey || !plan?.tenureId) return;
    const state = getState(scope);
    const record = state?.tenures?.[plan.tenureId];
    if (!state || !record || state.enabled === false || record.status === 'retired') return;
    resetStallTracker(record, { clearCompletedDiagnosis: false });
    record.lastSubstantiveProgressAt = at();
    enqueueEvent(state, record, 'task_receipt', {
      planId: plan.id,
      parentSessionId: plan.parentSessionId,
      taskId: task?.id,
      role: task?.role,
      sessionId: task?.sessionId ?? null,
      status,
      summary: safeStr(summary, 500),
    });
  }

  function onFindingPublished({ scope, finding }) {
    if (disposed || !autoProvision || !scope?.cwd || !scope?.ownerKey || !finding) return;
    const tenure = findCurrentTenureForScope(scope);
    if (!tenure) return;
    const state = getState(scope);
    const record = state?.tenures?.[tenure.tenureId];
    if (!state || !record || state.enabled === false || record.status === 'retired') return;
    record.lastEventAt = at();
    if (['dead-end', 'open-question', 'conclusion'].includes(finding.category)) {
      enqueueEvent(state, record, 'finding_published', {
        category: finding.category,
        title: safeStr(finding.title, 160),
        summary: safeStr(finding.summary, 400),
        from: finding.from ?? null,
        sourceRole: finding.sourceRole ?? null,
      });
    } else {
      saveState(state);
    }
  }

  async function handleExtensionEvent({ body, principal, expiresAt }) {
    if (disposed) fail(503, 'research-supervisor-closed');
    if (!object(body) || !ID.test(body.sessionId ?? '') || !['session_start', 'user_prompt', 'turn_settled', 'checkpoint'].includes(body.eventType)) {
      fail(400, 'research-supervisor-event-invalid');
    }
    const verified = await deps.authorize({ sessionId: body.sessionId, principal, expiresAt });
    const scope = { cwd: verified.cwd, ownerKey: verified.ownerKey };
    const tenure = findCurrentTenureForScope(scope);
    if (!tenure) {
      return { status: 'ok', persistentSupervisorActive: false, supervision: null };
    }
    const callerProv = researchProvenanceOf(verified.parent);
    if (isPersistentSupervisorProvenance(callerProv)) {
      const active = isActivePersistentSupervisor(body.sessionId) && callerProv.charterHash === verified.charterHash && callerProv.adoptionId === verified.adoptionId;
      return { status: 'ok', persistentSupervisorActive: active, isSupervisorSelf: true, supervision: snapshotForScope(scope, tenure.tenureId) };
    }

    const state = ensureState(scope);
    const existing = state.tenures[tenure.tenureId];
    if (!autoProvision || state.enabled === false || (tenure.adoptionId && tenure.adoptionId !== verified.adoptionId)
        || (existing?.adoptionId && existing.adoptionId !== verified.adoptionId)) {
      return { status: 'ok', persistentSupervisorActive: false, supervision: snapshotForScope(scope, tenure.tenureId) };
    }
    // Persist the caller's authorized event before returning. Retirement and
    // launch may be slow; only the verified successor may drain this queue.
    const record = state.tenures[tenure.tenureId] ??= defaultTenureRecord(tenure.tenureId, tenure.mainSessionId, at());
    const response = () => ({
      status: 'ok',
      persistentSupervisorActive: isCurrent(state, record) && !record.bindingPending && record.charterHash === verified.charterHash && !!record.supervisorSessionId,
      supervision: snapshotForScope(scope, tenure.tenureId),
    });
    if (!isCurrent(state, record)) return response();
    void ensureForTenure(tenure).then(current => deliverPendingForRecord(state, current)).catch(() => {});

    const payload = object(body.payload) ? body.payload : {};
    const isMainCaller = verified.parent.id === tenure.mainSessionId;
    if (typeof payload.goalHermesActive === 'boolean' && isMainCaller) {
      record.activeGoalHermes = payload.goalHermesActive;
    }

    if (body.eventType === 'session_start') {
      record.updatedAt = at();
      saveState(state);
      return response();
    }

    if (body.eventType === 'checkpoint') {
      enqueueEvent(state, record, 'checkpoint', {
        sessionId: verified.parent.id,
        stageId: safeStr(payload.stageId, 128),
        kind: safeStr(payload.kind, 64),
      });
      return response();
    }

    if (body.eventType === 'user_prompt' && isMainCaller) {
      const excerpt = safeStr(payload.promptExcerpt, 800).trim();
      if (/^\[(?:research_communication|research_dispatch|mainline-supervision|mainline-supervisor-wakeup)\b/.test(excerpt)) {
        return response();
      }
      const hadStop = payload.hadUserStopIntent === true;
      record.lastUserPromptAt = at();
      record.lastUserPromptExcerpt = excerpt;
      record.nextExternalCheckAt = null;
      resetStallTracker(record, { clearCompletedDiagnosis: true });
      if (!hadStop && excerpt.length >= 8) {
        enqueueEvent(state, record, 'user_prompt', {
          mainSessionId: verified.parent.id,
          promptExcerpt: excerpt,
          goalHermesActive: record.activeGoalHermes,
        });
      } else {
        saveState(state);
      }
      return response();
    }

    if (body.eventType === 'turn_settled' && isMainCaller) {
      const diff = object(payload.actionDiff) ? payload.actionDiff : {};
      const substantive = Number.isInteger(diff.substantiveActions) ? diff.substantiveActions : 0;
      const askedUser = diff.askedUser === true;
      const hadStop = diff.hadUserStopIntent === true;
      const pendingChildren = payload.pendingChildren === true || deps.hasActivePlans?.(verified.parent.id, tenure.tenureId) === true;
      const tunnelVision = object(diff.tunnelVisionSignal) ? diff.tunnelVisionSignal : null;

      record.stallTracker ??= { stallKey: null, consecutiveNoProgressRounds: 0, fused: false, fusedReason: null, lastProbeAt: null, lastActionDiff: null };
      record.stallTracker.lastActionDiff = {
        substantiveActions: substantive,
        dispatchedPlans: Array.isArray(diff.dispatchedPlans) ? diff.dispatchedPlans.slice(0, 8) : [],
        executedCommands: Array.isArray(diff.executedCommands) ? diff.executedCommands.slice(0, 8) : [],
        modifiedCodeOrDataFiles: Array.isArray(diff.modifiedCodeOrDataFiles) ? diff.modifiedCodeOrDataFiles.slice(0, 16) : [],
        modifiedDocOrNoteFiles: Array.isArray(diff.modifiedDocOrNoteFiles) ? diff.modifiedDocOrNoteFiles.slice(0, 16) : [],
        readOnlyCalls: Number.isInteger(diff.readOnlyCalls) ? diff.readOnlyCalls : 0,
        askedUser,
        errorCount: Number.isInteger(diff.errorCount) ? diff.errorCount : 0,
        repeatedErrorSignature: safeStr(diff.repeatedErrorSignature, 240) || null,
        tunnelVisionSignal: tunnelVision,
        lastAssistantSummary: safeStr(diff.lastAssistantSummary, 1200),
      };

      if (tunnelVision) {
        enqueueEvent(state, record, 'tunnel_vision', {
          mainSessionId: verified.parent.id,
          tunnelVisionSignal: tunnelVision,
          actionDiff: record.stallTracker.lastActionDiff,
          guidance: 'Detected repeated error loop / local assumption trap. Apply 4-step Assumption Audit & Reframing (surface hidden premise -> minimal falsification check -> reframe from mainline -> audit next Plan).',
        });
      }

      if (substantive > 0) {
        resetStallTracker(record, { clearCompletedDiagnosis: false });
        record.lastSubstantiveProgressAt = at();
        saveState(state);
        return response();
      }

      // Substantive actions === 0 on turn_settled: check exemptions before stall diagnosis.
      const settledDiagnosisQuiet = record.diagnosis && ['GOAL_COMPLETED', 'MAIN_ASSERTED_COMPLETE', 'RESOURCE_EXTERNAL_WAIT', 'RESOURCE_HARD_BLOCK'].includes(record.diagnosis.category)
        && (!record.lastUserPromptAt || Date.parse(record.diagnosis.updatedAt) >= Date.parse(record.lastUserPromptAt));

      if (record.activeGoalHermes || pendingChildren || askedUser || hadStop || settledDiagnosisQuiet || record.stallTracker.fused) {
        record.updatedAt = at();
        saveState(state);
        return response();
      }

      const stallKey = `${record.lastUserPromptAt ?? 'init'}:${record.lastSubstantiveProgressAt ?? 'none'}`;
      if (record.stallTracker.stallKey !== stallKey) {
        record.stallTracker.stallKey = stallKey;
        record.stallTracker.consecutiveNoProgressRounds = 0;
        record.stallTracker.fused = false;
        record.stallTracker.fusedReason = null;
      }
      record.stallTracker.consecutiveNoProgressRounds += 1;
      const round = record.stallTracker.consecutiveNoProgressRounds;
      record.stallTracker.lastProbeAt = at();

      if (round > MAX_STALL_ROUNDS) {
        record.stallTracker.fused = true;
        record.stallTracker.fusedReason = `连续 ${MAX_STALL_ROUNDS} 轮诊断与核销后主会话仍无实质执行动作（仅口头回复或修改进度笔记），已自动熔断续推，等待新变化或人工接管。`;
        record.status = 'stalled';
        record.diagnosis = {
          category: 'LIP_SERVICE_STALL',
          summary: record.stallTracker.fusedReason,
          evidence: record.stallTracker.lastActionDiff.modifiedDocOrNoteFiles ?? [],
          updatedAt: at(),
          nextAction: '等待用户输入或新任务变化解锁，或由用户在 Dashboard 接管。',
          targetSessionIds: [verified.parent.id],
        };
        record.history = [...(record.history ?? []), { at: at(), category: 'LIP_SERVICE_STALL', summary: record.stallTracker.fusedReason }].slice(-MAX_HISTORY_ITEMS);
        saveState(state);
        return response();
      }

      const eventKind = round === 1 ? 'stall_check' : round === 2 ? 'lip_service_alert' : 'final_escalation';
      enqueueEvent(state, record, eventKind, {
        round,
        maxRounds: MAX_STALL_ROUNDS,
        mainSessionId: verified.parent.id,
        actionDiff: record.stallTracker.lastActionDiff,
        guidance: round === 1
          ? 'Main Agent settled with 0 substantive actions and no pending children. Communicate with Main Agent FIRST to diagnose whether GOAL_COMPLETED, SELF_STOPPED, RESOURCE_EXTERNAL_WAIT, RESOURCE_HARD_BLOCK, CHARTER_DRIFT_BY_USER, or METHOD_DEADLOCK. Do NOT suggest ask_user by default.'
          : round === 2
          ? 'LIP-SERVICE RECEIPT: Main Agent again completed a turn with substantiveActions=0 (no code/data edit, no real execution command, no research_dispatch). Confront Main Agent with this exact Action Diff receipt, uncover any hidden hesitation/stale constraint, and demand an immediate minimal verifiable step or research_dispatch delegation.'
          : 'FINAL ESCALATION ROUND (3/3): Last attempt before auto-fuse. Push a concrete minimal ice-breaker or Deep Re-Plan if ultra-hard, or confirm legitimate completion/external-wait via report_state.',
      });
    }

    return response();
  }

  async function handleSupervisorReport({ body, principal, expiresAt }) {
    if (disposed) fail(503, 'research-supervisor-closed');
    if (!object(body) || !ID.test(body.sessionId ?? '')) fail(400, 'research-supervisor-report-invalid');
    if (!SUPERVISOR_DIAGNOSIS_CATEGORIES.includes(body.category)) fail(400, 'research-supervisor-category-invalid');
    const summary = safeStr(body.summary, 2000).trim();
    if (!summary) fail(400, 'research-supervisor-summary-required');

    const verified = await deps.authorize({ sessionId: body.sessionId, principal, expiresAt });
    const prov = researchProvenanceOf(verified.parent);
    if (!isPersistentSupervisorProvenance(prov)) fail(403, 'research-supervisor-only');

    const scope = { cwd: verified.cwd, ownerKey: verified.ownerKey };
    const state = getState(scope);
    const tenureId = prov.tenureId;
    const record = state?.tenures[tenureId];
    if (!isCurrent(state, record) || record.bindingPending || record.charterHash !== verified.charterHash
        || record.adoptionId !== verified.adoptionId || !matchesSupervisor(verified.parent, record, state.cwd)
        || syncSessionIdentity(state, record)?.id !== body.sessionId) fail(409, 'research-supervisor-stale');

    const evidence = Array.isArray(body.evidence)
      ? body.evidence.filter(e => typeof e === 'string' && e.trim()).map(e => safeStr(e, 512)).slice(0, 16)
      : [];
    const targetSessionIds = Array.isArray(body.targetSessionIds)
      ? body.targetSessionIds.filter(id => typeof id === 'string' && ID.test(id)).slice(0, 16)
      : [];
    const nextAction = safeStr(body.nextAction, 500).trim() || null;
    const timestamp = at();

    record.diagnosis = {
      category: body.category,
      summary,
      evidence,
      updatedAt: timestamp,
      nextAction,
      targetSessionIds,
    };
    if (record.catchupPending && evidence.length && /^\[charter_rebind_catchup\]\s+\S/.test(summary)) record.catchupPending = false;
    record.lastCheckAt = timestamp;
    record.updatedAt = timestamp;
    record.history = [...(record.history ?? []), { at: timestamp, category: body.category, summary: summary.slice(0, 280) }].slice(-MAX_HISTORY_ITEMS);

    if (body.category === 'RESOURCE_EXTERNAL_WAIT') {
      const mins = Number.isFinite(body.externalWaitMinutes)
        ? Math.max(MIN_EXTERNAL_WAIT_MINUTES, Math.min(MAX_EXTERNAL_WAIT_MINUTES, Math.round(body.externalWaitMinutes)))
        : DEFAULT_EXTERNAL_WAIT_MINUTES;
      record.externalCheckIntervalMs = mins * 60_000;
      record.nextExternalCheckAt = new Date(nowMs() + record.externalCheckIntervalMs).toISOString();
      record.externalWaitReason = safeStr(body.externalWaitReason, 400).trim() || summary.slice(0, 240);
      record.status = 'waiting_external';
      resetStallTracker(record, { clearCompletedDiagnosis: false });
    } else if (['ON_TRACK', 'GOAL_COMPLETED', 'MAIN_ASSERTED_COMPLETE'].includes(body.category)) {
      record.nextExternalCheckAt = null;
      record.externalWaitReason = null;
      record.status = 'standby';
      resetStallTracker(record, { clearCompletedDiagnosis: false });
    } else if (body.category === 'LIP_SERVICE_STALL' && body.fused === true) {
      record.stallTracker.fused = true;
      record.stallTracker.fusedReason = summary;
      record.status = 'stalled';
    } else if (['RESOURCE_HARD_BLOCK', 'METHOD_DEADLOCK', 'CHARTER_DRIFT_BY_USER', 'CAPABILITY_REPLAN'].includes(body.category)) {
      record.nextExternalCheckAt = null;
      record.status = 'escalated';
    } else {
      record.status = 'monitoring';
    }

    saveState(state);
    return { status: 'ok', supervision: snapshotForScope(scope, tenureId) };
  }

  function snapshotForScope(scope, currentTenureId = null) {
    if (!scope?.cwd || !scope?.ownerKey) return null;
    const state = getState(scope);
    if (!state) return null;
    const tenureId = currentTenureId ?? Object.keys(state.tenures).find(id => state.tenures[id]?.status !== 'retired') ?? null;
    const record = tenureId ? state.tenures[tenureId] : null;
    const enabled = autoProvision && state.enabled !== false;
    if (!record) {
      return {
        enabled,
        bindingPending: false,
        catchupPending: false,
        tenureId: null,
        mainSessionId: null,
        supervisorSessionId: null,
        status: enabled ? 'standby' : 'disabled',
        activeGoalHermes: false,
        lastEventAt: null,
        lastCheckAt: null,
        lastHibernatedAt: null,
        nextExternalCheckAt: null,
        externalWaitReason: null,
        stallRounds: 0,
        fused: false,
        fusedReason: null,
        diagnosis: null,
        historyCount: 0,
      };
    }
    return {
      enabled,
      bindingPending: record.bindingPending === true,
      catchupPending: record.catchupPending === true,
      tenureId: record.tenureId,
      mainSessionId: record.mainSessionId,
      supervisorSessionId: record.supervisorSessionId,
      status: !enabled ? 'disabled' : record.bindingPending ? 'provisioning' : record.status,
      activeGoalHermes: record.activeGoalHermes === true,
      lastEventAt: record.lastEventAt ?? null,
      lastCheckAt: record.lastCheckAt ?? null,
      lastHibernatedAt: record.lastHibernatedAt ?? null,
      nextExternalCheckAt: record.nextExternalCheckAt ?? null,
      externalWaitReason: record.externalWaitReason ?? null,
      stallRounds: record.stallTracker?.consecutiveNoProgressRounds ?? 0,
      fused: record.stallTracker?.fused === true,
      fusedReason: record.stallTracker?.fusedReason ?? null,
      diagnosis: record.diagnosis ? copy(record.diagnosis) : null,
      historyCount: record.history?.length ?? 0,
    };
  }

  async function tick() {
    if (disposed) return;
    const hasTenureSource = typeof deps.listActiveTenures === 'function';
    const activeTenures = hasTenureSource ? (deps.listActiveTenures() ?? []) : [];
    if (!autoProvision) {
      // A host restarted with supervision off may still own an idle process.
      for (const tenure of activeTenures) {
        const state = getState(tenure);
        const record = state?.tenures[tenure.tenureId];
        if (belongsToCurrentTenure(state, record)) await maybeHibernateRecord(state, record);
      }
      return;
    }

    // 1. Default-on auto-provisioning for all active tenures in adopted workspaces.
    for (const tenure of activeTenures) {
      if (tenure.adopted === false) continue;
      try { await ensureForTenure(tenure, { force: false }); } catch { /* best-effort */ }
    }

    // 2. Reconcile timers, deliveries, retirements, and cold hibernation.
    for (const state of [...states.values()]) {
      for (const record of Object.values(state.tenures)) {
        if (record.status === 'retired' || state.enabled === false) continue;
        if (hasTenureSource && findCurrentTenureForScope(state)?.tenureId !== record.tenureId) {
          // Tenure is no longer current (switched or detached): retire old supervisor.
          const supId = findSupervisorSession(record, state.cwd)?.id ?? null;
          record.status = 'retired';
          record.pendingEvents = [];
          record.nextExternalCheckAt = null;
          record.updatedAt = at();
          saveState(state);
          if (supId) await retireSupervisorProcess(supId);
          continue;
        }

        if (!isCurrent(state, record) || record.bindingPending) continue;

        // External wait scheduled re-check (e.g., HPC compute queue check).
        if (record.nextExternalCheckAt && nowMs() >= Date.parse(record.nextExternalCheckAt)) {
          record.nextExternalCheckAt = null;
          enqueueEvent(state, record, 'external_wait_recheck', {
            mainSessionId: record.mainSessionId,
            externalWaitReason: record.externalWaitReason,
            guidance: 'Scheduled external-wait re-check triggered. Coordinate with Main Agent to verify external/HPC progress, continue parallel or follow-up work if ready, or reschedule RESOURCE_EXTERNAL_WAIT if still running.',
          });
        }

        // Periodic in-flight progress check while plans are actively running.
        const hasActivePlans = deps.hasActivePlans?.(record.mainSessionId, record.tenureId) === true;
        if (hasActivePlans && record.pendingEvents.length === 0) {
          const lastCheckMs = Math.max(Date.parse(record.lastCheckAt ?? 0) || 0, Date.parse(record.lastWakeAt ?? 0) || 0, Date.parse(record.createdAt ?? 0) || 0);
          if (nowMs() - lastCheckMs >= periodicCheckMs) {
            enqueueEvent(state, record, 'periodic_progress_check', {
              mainSessionId: record.mainSessionId,
              guidance: 'Periodic in-flight check (active Plans running). Call research_dispatch action="status" to verify active Plan dispatchers and tasks stay aligned with 《目标与约束》. Stay silent toward Main Agent if ON_TRACK.',
            });
          }
        }

        // Deliver any queued events (auto-waking hibernated supervisor if needed).
        if (record.pendingEvents.length > 0) {
          const current = await ensureForTenure(findCurrentTenureForScope(state));
          await deliverPendingForRecord(state, current);
        } else {
          await maybeHibernateRecord(state, record);
        }
      }
    }
  }

  function acknowledgeReceipt(sessionId, promptId) {
    const hit = locateRecordBySessionId(sessionId);
    if (!hit) return;
    const { state, record } = hit;
    if (isCurrent(state, record) && record.delivery?.sessionId === sessionId
        && record.delivery.promptId === promptId && record.supervisorSessionId === sessionId) {
      const ids = new Set(record.delivery.ids);
      const next = { ...record, pendingEvents: record.pendingEvents.filter(event => !ids.has(event.id)),
        lastDeliverySentAt: null, lastWakeAt: at() };
      next.updatedAt = next.lastWakeAt;
      delete next.delivery;
      // Keep live references intact. A failed durable commit leaves the exact
      // in-flight envelope retryable both here and after restart.
      const draft = { ...state, tenures: { ...state.tenures, [record.tenureId]: next } };
      saveState(draft);
      Object.assign(state, { revision: draft.revision, updatedAt: draft.updatedAt });
      Object.assign(record, next);
      delete record.delivery;
    }
  }

  function dispose() {
    disposed = true;
    inFlightProvision.clear();
    inFlightWake.clear();
    inFlightHibernate.clear();
  }

  return {
    ensureForTenure,
    onTenureChanged,
    onPlanDispatched,
    onTaskReceipt,
    onFindingPublished,
    handleExtensionEvent,
    handleSupervisorReport,
    wakeSupervisor,
    isHibernatedSupervisor,
    isActivePersistentSupervisor,
    snapshotForScope,
    acknowledgeReceipt,
    tick,
    dispose,
  };
}
