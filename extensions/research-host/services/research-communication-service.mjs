/** Durable parent/child and workflow peer messages. Transport receipt, processing and reply are independent. */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { ResearchSessionError, researchProvenanceOf, isPersistentSupervisorProvenance } from './research-session-service.mjs';
import { findingFromMessage } from './research-blackboard-service.mjs';

const SCHEMA = 'pi-research-communication.v1';
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const ENDED = new Set(['ended', 'closed', 'archived']);
const TERMINAL = new Set(['completed', 'blocked', 'failed']);
const MAX_MESSAGE_BYTES = 16 * 1024;
const INBOX_BYTES = 24 * 1024;
const INTENTS = ['handoff', 'challenge', 'verify', 'correction', 'conclusion', 'question', 'progress'];
const INELIGIBLE_PEERS = new Set(['recipient-not-found', 'peer-ended', 'scope-mismatch', 'relationship-invalid'].map(code => 'research-communication-' + code));
const fail = (status, code) => { throw new ResearchSessionError(status, 'research-communication-' + code); };
const hash = value => createHash('sha256').update(value).digest('hex');
const sameScope = (a, b) => ['cwd', 'ownerKey', 'charterHash', 'adoptionId'].every(key => a[key] === b[key]);
const text = (value, maximum) => typeof value === 'string' && value.trim().length > 0 && value.length <= maximum && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value);
const isPeer = row => row?.edgeKind === 'peer' || row?.edgeKind === 'cross-plan-peer';
const tenure = row => row?.tenureId ?? null;
const endpointKey = peer => peer.planId ? `${peer.planId}:${peer.taskId}` : peer.sessionId;
const sourceEndpoint = row => ({ planId: row.sourcePlanId === undefined ? row.targetPlanId : row.sourcePlanId, taskId: row.sourceTaskId, sessionId: row.from });
const targetEndpoint = row => ({ planId: row.targetPlanId, taskId: row.targetTaskId, sessionId: row.boundAt ? row.to : null });
const matchesEndpoint = (peer, provenance) => (peer.planId ?? null) === (provenance?.dispatchId ?? null)
  && (peer.taskId ?? null) === (provenance?.taskId ?? null) && peer.parentSessionId === provenance?.parentSessionId;

export function createResearchCommunicationStore(directory) {
  directory = path.resolve(directory);
  function ensureDirectory() {
    let cursor = path.parse(directory).root;
    for (const part of directory.slice(cursor.length).split(path.sep).filter(Boolean)) {
      cursor = path.join(cursor, part);
      try { fs.mkdirSync(cursor, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
      const stat = fs.lstatSync(cursor);
      if (!stat.isDirectory() || stat.isSymbolicLink()) fail(503, 'store-unsafe');
    }
  }
  return {
    directory,
    readAll() {
      ensureDirectory();
      return fs.readdirSync(directory).filter(name => /^[a-f0-9]{64}\.json$/.test(name)).map(name => {
        const file = path.join(directory, name), fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        try {
          const stat = fs.fstatSync(fd);
          if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_MESSAGE_BYTES) fail(503, 'store-unsafe');
          const value = JSON.parse(fs.readFileSync(fd, 'utf8'));
          if (value.schema !== SCHEMA || !ID.test(value.id) || !ID.test(value.from) || !ID.test(value.to)
              || typeof value.fingerprint !== 'string' || hash(value.id) + '.json' !== name) fail(503, 'store-invalid');
          return value;
        } finally { fs.closeSync(fd); }
      });
    },
    write(value) {
      ensureDirectory();
      const file = path.join(directory, hash(value.id) + '.json');
      if (fs.existsSync(file) && (!fs.lstatSync(file).isFile() || fs.lstatSync(file).isSymbolicLink())) fail(503, 'store-unsafe');
      const serialized = JSON.stringify(value);
      if (Buffer.byteLength(serialized) > MAX_MESSAGE_BYTES) fail(400, 'message-too-large');
      const temporary = file + '.' + randomUUID() + '.tmp';
      const fd = fs.openSync(temporary, 'wx', 0o600);
      try { fs.writeFileSync(fd, serialized); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      try { fs.renameSync(temporary, file); } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
      const dir = fs.openSync(directory, 'r');
      try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
    },
  };
}

export function createResearchCommunicationService(deps) {
  const messages = new Map((deps.store?.readAll() ?? []).map(row => [row.id, structuredClone(row)]));
  const now = deps.now ?? (() => new Date());
  const maxPeerMessages = deps.maxPeerMessages ?? Infinity;
  let tail = Promise.resolve(), disposed = false;
  const assertOpen = () => { if (disposed) fail(503, 'service-closed'); };
  const serial = fn => { const next = tail.then(fn); tail = next.catch(() => {}); return next; };
  const persist = row => {
    assertOpen(); const copy = structuredClone(row);
    if (!messages.has(copy.id) && Buffer.byteLength(JSON.stringify(copy)) > MAX_MESSAGE_BYTES - 1024) fail(400, 'message-too-large');
    deps.store?.write(copy); messages.set(copy.id, copy); return copy;
  };
  const scopeOf = row => ({ cwd: row.cwd, ownerKey: row.ownerKey, charterHash: row.charterHash, adoptionId: row.adoptionId });
  const scopedProvenance = (row, id) => {
    const session = deps.getSession(id), p = researchProvenanceOf(session);
    return p && p.workflowCwd === row.cwd && p.adoptionId === row.adoptionId && p.charterHash === row.charterHash
      && (!session.principalOwner || JSON.stringify([session.principalOwner.iss, session.principalOwner.sub]) === row.ownerKey) ? p : null;
  };
  const broadcastId = (verified, audience, requestId) => 'broadcast-' + hash(JSON.stringify([scopeOf(verified), verified.parent.id, audience, requestId])).slice(0, 48);
  const targetMatches = (row, p) => matchesEndpoint({ ...targetEndpoint(row), parentSessionId: row.targetParentId ?? row.senderParentId }, p)
    && tenure(row) === tenure(p);
  const projection = row => ({ id: row.id, from: row.from, to: row.to, kind: row.kind, summary: row.summary,
    evidence: row.evidence, status: row.status, replyTo: row.replyTo, createdAt: row.createdAt,
    delivered: !!row.deliveredAt, processed: !!row.processedAt, resolved: !!row.resolvedBy,
    notificationId: row.notificationId, processExitVerified: false,
    ...(row.reportAttempt !== undefined ? { reportAttempt: row.reportAttempt } : {}),
    ...(row.resumedBy ? { resumedBy: row.resumedBy } : {}),
    ...(row.intent ? { intent: row.intent } : {}),
    ...(isPeer(row) ? { edgeKind: row.edgeKind, crossPlan: row.edgeKind === 'cross-plan-peer', sourceTaskId: row.sourceTaskId, sourceRole: row.sourceRole,
      sourcePlanId: sourceEndpoint(row).planId, targetRole: row.targetRole,
      targetPlanId: row.targetPlanId, targetTaskId: row.targetTaskId, deferredToQueued: !!row.deferredToQueued,
      deferred: !row.boundAt && !row.expiredAt, peerSettled: peerSettled(row),
      ...(row.expiredAt ? { expired: true } : {}),
      ...(peerSettled(row) ? { notice: 'Peer assignment ended. Escalate unresolved work to parent.' } : {}) } : {}) });

  function peerContext(verified, allowMain = false) {
    const main = allowMain ? deps.getMainPeerContext?.(verified) : null;
    if (main) return main;
    const p = researchProvenanceOf(verified.parent);
    const context = deps.getPeerContext?.(verified.parent.id, verified);
    if (!context || !matchesEndpoint({ ...context.task, planId: context.plan.id, parentSessionId: context.plan.parentSessionId }, p)
        || tenure(context.plan) !== tenure(p)) fail(403, 'relationship-invalid');
    if (!sameScope(context.plan, verified)) fail(409, 'scope-mismatch');
    return context;
  }
  const peerTask = (planId, taskId) => deps.getPeerTask?.({ planId, taskId });
  const ownPeers = context => context.peers.map(peer => ({ planId: context.plan.id, parentSessionId: context.plan.parentSessionId, ...peer }));
  const workflowPeers = context => [...ownPeers(context), ...(context.crossPlanPeers ?? [])];
  function receivedBy(row, verified) {
    return !settledAssignmentCommand(row) && row.to === verified.parent.id && (!isPeer(row) || row.boundAt && targetMatches(row, researchProvenanceOf(verified.parent)));
  }
  function peerSettled(row) {
    if (!isPeer(row) || row.kind !== 'request' || row.resolvedBy) return false;
    return row.peerSettled === true || [sourceEndpoint(row), targetEndpoint(row)].some(({ planId, taskId, sessionId }) => {
      if (sessionId && deps.isHibernatedSupervisor?.(sessionId) === true) return false;
      const state = planId && peerTask(planId, taskId)?.state;
      if (state === 'unconfirmed') return false;
      if (state === 'ended') return true;
      const session = sessionId && (deps.getSession(sessionId) ?? deps.history?.().find(item => item.id === sessionId));
      if (session?.nativeLivenessUnknown && !session.workerExit) return false;
      const token = researchProvenanceOf(session)?.spawnToken;
      return ENDED.has(session?.status) || Number.isFinite(session?.archivedAt) || (!planId && token && hasReport(token));
    });
  }
  function refreshPeerMessages() {
    for (let row of messages.values()) {
      if (!isPeer(row)) continue;
      // Repair the second half of an interrupted durable reply before notifying
      // either endpoint or evaluating retirement.
      const original = row.kind === 'reply' ? messages.get(row.replyTo) : null;
      if (isPeer(original) && original.kind === 'request' && !original.resolvedBy
          && original.from === row.to && original.to === row.from && sameScope(original, row)
          && tenure(original) === tenure(row) && endpointKey(sourceEndpoint(original)) === endpointKey(targetEndpoint(row))
          && endpointKey(targetEndpoint(original)) === endpointKey(sourceEndpoint(row))) {
        persist({ ...original, resolvedBy: row.id, processedAt: original.processedAt ?? now().toISOString() });
      }
      const target = row.boundAt || row.expiredAt ? null : peerTask(row.targetPlanId, row.targetTaskId);
      if (target?.state === 'ended') {
        row = persist({ ...row, expiredAt: now().toISOString(), processedAt: row.processedAt ?? now().toISOString() });
      } else if (target?.state === 'in_progress' && target.sessionId) {
        const session = deps.getSession(target.sessionId), p = researchProvenanceOf(session);
        if (targetMatches(row, p)) {
          row = persist({ ...row, to: target.sessionId, boundAt: now().toISOString() });
        }
      }
      if (peerSettled(row) && !row.peerSettled) persist({ ...row, peerSettled: true });
    }
  }
  function selectPeer(context, target, crossPlan, original) {
    const peers = workflowPeers(context);
    if (original) return peers.find(peer => endpointKey(peer) === endpointKey(sourceEndpoint(original)) && peer.sessionId === original.from);
    const find = rows => {
      const matches = rows.filter(peer => peer.sessionId === target || peer.taskId === target || endpointKey(peer) === target);
      if (matches.length > 1 || matches[0]?.sessionId !== target && matches.length && deps.getSession(target)) fail(403, 'relationship-invalid');
      return matches[0];
    };
    if (typeof target !== 'string') fail(400, 'recipient-invalid');
    return (crossPlan ? undefined : find(ownPeers(context))) ?? find(peers);
  }
  async function peerReceiver(input, verified, context, peer) {
    if (!peer || peer.sessionId === verified.parent.id) fail(403, 'relationship-invalid');
    if (context.state === 'ended' || peer.state === 'ended') fail(409, 'peer-ended');
    if (context.state === 'unconfirmed' || peer.state === 'unconfirmed') fail(409, 'peer-unconfirmed');
    if (peer.sessionId) {
      let checked;
      const hibernated = deps.isHibernatedSupervisor?.(peer.sessionId) === true;
      try {
        const liveRow = deps.getSession(peer.sessionId);
        if (hibernated && (!liveRow || ENDED.has(liveRow.status))) {
          const historic = (deps.history?.() ?? []).find(row => row.id === peer.sessionId) ?? liveRow;
          if (!historic) fail(404, 'recipient-not-found');
          checked = deps.verifyHistoricalChild
            ? await deps.verifyHistoricalChild({ parent: { ...historic, status: 'ended' }, principal: input.principal, expiresAt: input.expiresAt })
            : await deps.authorize({ sessionId: peer.sessionId, principal: input.principal, expiresAt: input.expiresAt });
        } else {
          checked = await deps.authorize({ sessionId: peer.sessionId, principal: input.principal, expiresAt: input.expiresAt });
        }
      } catch { fail(404, 'recipient-not-found'); }
      assertOpen();
      if (!sameScope(checked, verified)) fail(409, 'scope-mismatch');
      const p = researchProvenanceOf(checked.parent);
      if (!matchesEndpoint(peer, p) || tenure(p) !== tenure(context.plan)) fail(403, 'relationship-invalid');
      if (hibernated) void deps.wakeSupervisor?.(peer.sessionId, 'peer-message');
    }
    const fresh = peerContext(verified, context.main === true), current = workflowPeers(fresh).find(row => endpointKey(row) === endpointKey(peer));
    if (fresh.state === 'ended' || current?.state === 'ended') fail(409, 'peer-ended');
    if (fresh.state === 'unconfirmed' || current?.state === 'unconfirmed') fail(409, 'peer-unconfirmed');
    if (!current || current.sessionId !== peer.sessionId) fail(403, 'relationship-invalid');
    return current;
  }
  function savePeer(input, verified, context, peer, kind, evidence, original, audience, createdAt = now().toISOString()) {
    if (peer.state === 'queued' && (kind === 'request' || kind === 'reply')) fail(409, 'peer-queued');
    if (original && peerSettled(original)) fail(409, 'peer-settled');
    const body = input.body;
    const crossPlan = peer.planId !== context.plan.id;
    const endpoint = endpointKey(peer);
    const source = endpointKey({ planId: context.plan.id, taskId: context.task.taskId, sessionId: verified.parent.id });
    const recipientKey = crossPlan || peer.planId === null ? endpoint : peer.taskId;
    const id = 'message-' + hash(JSON.stringify([scopeOf(verified), verified.parent.id, body.requestId,
      ...(audience ? [audience, recipientKey] : [])])).slice(0, 48);
    const fingerprint = hash(JSON.stringify([scopeOf(verified), verified.parent.id, context.plan.id, peer.taskId,
      kind, body.summary, evidence, original?.id ?? null, !!audience, ...(crossPlan || peer.planId === null ? [endpoint] : []),
      ...(body.intent ? [body.intent] : [])]));
    let saved = messages.get(id);
    if (saved && saved.fingerprint !== fingerprint) fail(409, 'request-conflict');
    if (original?.resolvedBy && original.resolvedBy !== id) fail(409, 'reply-conflict');
    if (!saved && !audience && Number.isFinite(maxPeerMessages) && [...messages.values()].filter(row => {
      if (!isPeer(row) || row.broadcast || !sameScope(row, verified) || tenure(row) !== tenure(context.plan)) return false;
      const from = endpointKey(sourceEndpoint(row)), to = endpointKey(targetEndpoint(row));
      return from === source && to === endpoint || from === endpoint && to === source;
    }).length >= maxPeerMessages) fail(409, 'peer-loop-limit');
    saved ??= persist({ schema: SCHEMA, id, ...scopeOf(verified), from: verified.parent.id,
      to: peer.sessionId ?? peer.taskId, senderParentId: context.plan.parentSessionId, targetParentId: peer.parentSessionId,
      edgeKind: crossPlan ? 'cross-plan-peer' : 'peer',
      ...(kind === 'request' && input.requireNativeSource && input.nativeSource ? {nativeSource:structuredClone(input.nativeSource)} : {}),
      sourceTaskId: context.task.taskId, sourceRole: context.task.role, sourcePlanId: context.plan.id,
      targetPlanId: peer.planId, targetTaskId: peer.taskId, targetRole: peer.role, tenureId: tenure(context.plan),
      ...(audience ? { broadcast: true, broadcastId: broadcastId(verified, audience, body.requestId) } : {}),
      ...(peer.state === 'queued' ? { deferredToQueued: true } : {}),
      ...(peer.sessionId ? { boundAt: now().toISOString() } : {}),
      kind, summary: body.summary, evidence, ...(body.intent ? { intent: body.intent } : {}), ...(original ? { replyTo: original.id } : {}),
      fingerprint, notificationId: 'research-message-' + id, createdAt });
    if (original && !original.resolvedBy) persist({ ...original, resolvedBy: saved.id, processedAt: now().toISOString() });
    return saved;
  }
  async function broadcastPeers(input, verified, audience, kind, evidence) {
    if (!['progress', 'decision'].includes(kind)) {
      if (audience !== 'all-peers' || !['conclusion', 'correction'].includes(input.body.intent)) fail(400, 'kind-invalid');
      kind = input.body.intent === 'conclusion' ? 'decision' : 'progress';
    }
    const context = peerContext(verified, audience === 'all-peers');
    if (context.state === 'ended') fail(409, 'peer-ended');
    const group = broadcastId(verified, audience, input.body.requestId);
    const previous = [...messages.values()].find(row => row.broadcastId === group);
    if (previous && (previous.kind !== kind || previous.summary !== input.body.summary || previous.intent !== input.body.intent
        || JSON.stringify(previous.evidence) !== JSON.stringify(evidence))) fail(409, 'request-conflict');
    const candidates = audience === 'all-peers' ? workflowPeers(context) : ownPeers(context);
    const recipients = [];
    // Validate the whole audience before writing any fanout. Retried partial disk
    // failures reuse each recipient's deterministic message identity.
    for (const peer of candidates) {
      if (peer.state === 'ended' || peer.state === 'unconfirmed' || peer.sessionId === verified.parent.id) continue;
      try { recipients.push(await peerReceiver(input, verified, context, peer)); }
      catch (error) {
        if (error?.code === 'research-communication-peer-unconfirmed') continue;
        if (audience !== 'all-peers' || !INELIGIBLE_PEERS.has(error?.code)) throw error;
      }
    }
    const fresh = peerContext(verified, context.main === true);
    if (fresh.state === 'ended') fail(409, 'peer-ended');
    if (fresh.state === 'unconfirmed') fail(409, 'peer-unconfirmed');
    if (fresh.plan.id !== context.plan.id || tenure(fresh.plan) !== tenure(context.plan)) fail(409, 'scope-mismatch');
    const createdAt = previous?.createdAt ?? now().toISOString();
    const sent = recipients.map(peer => savePeer(input, verified, context, peer, kind, evidence, undefined, audience, createdAt));
    const finding = findingFromMessage(sent[0] ?? { id: group,
      kind, intent: input.body.intent, summary: input.body.summary, evidence, createdAt, from: verified.parent.id,
      sourceRole: context.task.role, sourcePlanId: context.plan.id, sourceTaskId: context.task.taskId });
    if (sent.length) deps.harvestFinding?.(verified, finding);
    else if (audience === 'all-peers') deps.blackboard?.harvest(verified, finding);
    await deliver();
    const activeCount = recipients.filter(peer => peer.state === 'in_progress').length;
    const result = { status: 'ok', tool: 'research_communication', persisted: true,
      // Count accepted live wakeups separately from persisted active recipients.
      deliveredCount: sent.filter(result => {
        const saved = messages.get(result.id);
        return !!(saved?.lastSentAt || saved?.deliveredAt);
      }).length, activeCount,
      queuedCount: recipients.filter(peer => peer.state === 'queued').length,
      skippedEnded: candidates.length - recipients.length, messages: [] };
    for (const row of sent) {
      result.messages.push({ id: row.id, targetPlanId: row.targetPlanId, targetTaskId: row.targetTaskId, deferred: !row.boundAt });
      if (Buffer.byteLength(JSON.stringify(result)) < INBOX_BYTES - 128) continue;
      result.messages.pop(); result.omittedMessages = sent.length - result.messages.length; break;
    }
    return result;
  }

  async function authorize(input, retainedReport = false) {
    try { return await deps.authorize(input); }
    catch (error) {
      if (!retainedReport || !deps.authorizeRetainedReport) throw error;
      return deps.authorizeRetainedReport(input);
    }
  }
  async function actor(input) {
    assertOpen();
    if (!input.body || !ID.test(input.body.sessionId ?? '')) fail(400, 'session-invalid');
    const checked = await authorize({ sessionId: input.body.sessionId, principal: input.principal, expiresAt: input.expiresAt }, input.body.action === 'report');
    assertOpen(); return checked;
  }
  async function receiver(input, verified, target, retainedReport = false, allowInactiveChild = false) {
    let other = deps.getSession(target);
    let fromHistory = false;
    if ((!other || ENDED.has(other.status)) && allowInactiveChild) {
      const historic = (deps.history?.() ?? []).find(row => row.id === target);
      if (historic) { other = { ...historic, status: 'ended' }; fromHistory = true; }
    }
    if (!other) fail(404, 'recipient-not-found');
    let checked;
    try {
      if (fromHistory || (allowInactiveChild && ENDED.has(other.status))) {
        checked = deps.verifyHistoricalChild
          ? await deps.verifyHistoricalChild({ parent: other, principal: input.principal, expiresAt: input.expiresAt })
          : await authorize({ sessionId: target, principal: input.principal, expiresAt: input.expiresAt }, true);
      } else {
        checked = await authorize({ sessionId: target, principal: input.principal, expiresAt: input.expiresAt }, retainedReport);
      }
    } catch { fail(404, 'recipient-not-found'); }
    assertOpen();
    if (!sameScope(checked, verified)) fail(409, 'scope-mismatch');
    const from = verified.parent, a = researchProvenanceOf(from), b = researchProvenanceOf(other);
    const parentEdge = a?.parentSessionId === other.id && a.workflowCwd === verified.cwd
      && a.charterHash === verified.charterHash && a.adoptionId === verified.adoptionId;
    const childEdge = b?.parentSessionId === from.id && b.workflowCwd === verified.cwd
      && b.charterHash === verified.charterHash && b.adoptionId === verified.adoptionId;
    if (from.id === other.id || !(parentEdge || childEdge)) fail(403, 'relationship-invalid');
    return checked;
  }
  function currentReport(row) {
    if (row.kind !== 'result' || row.resumedBy) return false;
    if (!row.sourcePlanId || !row.sourceTaskId) return true;
    const task = peerTask(row.sourcePlanId, row.sourceTaskId);
    return !!task && task.reportAttempt === (row.reportAttempt ?? 0) && task.sessionId === row.from;
  }
  const hasReport = (token, status = 'completed') => [...messages.values()].some(row => currentReport(row) && row.spawnToken === token && row.status === status);
  function childrenPending(verified, reportingAssignment, resolved) {
    // A failed preflight can leave an entire plan without a worker row.
    if (resolved === false || (!reportingAssignment && researchProvenanceOf(verified.parent)?.tasks?.length && resolved !== true)) return true;
    return (deps.listSessions?.() ?? []).some(child => {
      const p = researchProvenanceOf(child);
      if (!p || isPersistentSupervisorProvenance(p)) return false;
      if (p.parentSessionId !== verified.parent.id || p.charterHash !== verified.charterHash || p.adoptionId !== verified.adoptionId) return false;
      // reportAssignment checks the durable plan, including failures and clean
      // cancellations. Direct children still need their own completion receipt.
      if (p.dispatchId && p.taskId) {
        const task = peerTask(p.dispatchId, p.taskId);
        if (task?.parentSessionId === verified.parent.id) {
          if (reportingAssignment || resolved === true) return false;
          return task.rawStatus !== 'completed';
        }
      }
      return !hasReport(p.spawnToken) && !deps.isAssignmentCompleted?.(p.spawnToken);
    }) || (!reportingAssignment && deps.childrenPending?.(verified.parent.id) === true);
  }
  function childrenRunning(verified) {
    return (deps.listSessions?.() ?? []).some(child => {
      const p = researchProvenanceOf(child);
      if (!p || isPersistentSupervisorProvenance(p)) return false;
      return p.parentSessionId === verified.parent.id && p.charterHash === verified.charterHash && p.adoptionId === verified.adoptionId
        && (!ENDED.has(child.status) || (child.dataUnavailable && child.live !== false)) && !deps.isAssignmentCompleted?.(p.spawnToken)
        && ![...messages.values()].some(row => row.spawnToken === p.spawnToken && TERMINAL.has(row.status) && !row.resumedBy);
    }) || deps.childrenPending?.(verified.parent.id) === true;
  }
  async function settleResultRelease(saved) {
    if (saved.capacityReleased !== true || saved.capacityReleaseAppliedAt || !currentReport(saved)) return saved;
    // dispatch.handle already released the assignment in its own serialized lane.
    if (!saved.assignmentReported) await deps.releaseSession?.(saved.spawnToken);
    assertOpen();
    const latest = messages.get(saved.id);
    if (!currentReport(latest) || latest.capacityReleaseAppliedAt) return latest;
    return persist({ ...latest, capacityReleasePending: false, capacityReleaseAppliedAt: now().toISOString() });
  }
  // Only a committed command for this exact plan, task and attempt can follow
  // a replacement. Never re-address a generic old message by task name alone.
  function bindReplacements() {
    for (const row of messages.values()) {
      if (row.reopenFromAttempt === undefined || row.reopenEffectsAppliedAt) continue;
      const task = peerTask(row.targetPlanId, row.targetTaskId);
      if (!task?.sessionId || task.state !== 'in_progress' || task.parentSessionId !== row.from
          || task.reportAttempt !== row.targetAttempt || task.reopenCommandId !== row.id) continue;
      const target = scopedProvenance(row, task.sessionId);
      if (target?.dispatchId !== row.targetPlanId || target.taskId !== row.targetTaskId || target.parentSessionId !== row.from) continue;
      // The dispatcher already committed this exact command. Recover its local
      // effects even when the response was lost and the session did not change.
      for (const id of row.resumes ?? []) {
        const report = messages.get(id);
        if (report && !report.resumedBy && report.from === row.to && report.to === row.from && sameScope(report, row)) {
          persist({ ...report, resumedBy: row.id });
        }
      }
      const rebound = persist({ ...row, ...(task.sessionId === row.to ? {} : { replacedSessionId: row.to, to: task.sessionId }),
        downwardPending: false, resumeAppliedAt: row.resumeAppliedAt ?? now().toISOString() });
      const request = messages.get(rebound.replyTo);
      if (request && !request.resolvedBy && request.to === row.from && request.from === (rebound.replacedSessionId ?? row.to)
          && sameScope(request, row) && (request.sourceAttempt ?? 0) === row.reopenFromAttempt) {
        persist({ ...request, resolvedBy: row.id, processedAt: now().toISOString() });
      }
      const finding = findingFromMessage(rebound);
      if (finding) deps.harvestFinding?.(scopeOf(rebound), finding);
      persist({ ...rebound, reopenEffectsAppliedAt: now().toISOString() });
    }
  }
  function settledAssignmentCommand(row) {
    if (row.downwardPending || (row.resumes?.length && !row.resumeAppliedAt)) return true;
    if (!isPeer(row) && row.kind === 'request' && row.sourcePlanId && row.sourceTaskId && row.senderParentId === row.to) {
      const source = peerTask(row.sourcePlanId, row.sourceTaskId);
      if (!source || source.reportAttempt !== (row.sourceAttempt ?? 0) || source.sessionId !== row.from) return true;
    }
    if (row.targetAttempt === undefined) return false;
    if (!row.resumeAppliedAt) return true;
    const task = peerTask(row.targetPlanId, row.targetTaskId);
    return !task || task.sessionId !== row.to || task.reportAttempt !== row.targetAttempt || task.state !== 'in_progress';
  };
  function hasOpenParentRequest(sessionId) {
    const session = deps.getSession(sessionId);
    const parentId = researchProvenanceOf(session)?.parentSessionId;
    return [...messages.values()].some(row =>
      !isPeer(row) && row.from === sessionId && row.kind === 'request' && !row.resolvedBy && !settledAssignmentCommand(row)
      && (!parentId || row.to === parentId),
    );
  }
  function clearTerminalReport(spawnToken, reopenedById) {
    if (!spawnToken) return;
    for (const row of messages.values()) {
      if (row.kind === 'result' && row.spawnToken === spawnToken && !row.resumedBy) {
        persist({ ...row, resumedBy: reopenedById });
      }
    }
  }
  async function allowDownwardMessage(verified, checked, kind, command) {
    const p = researchProvenanceOf(checked.parent);
    if (['request', 'reply', 'decision'].includes(kind) && p?.parentSessionId === verified.parent.id) {
      const childEnded = ENDED.has(checked.parent.status);
      const assignmentNonActive = !!p.spawnToken && (deps.isAssignmentNonActive?.(p.spawnToken) === true || deps.isAssignmentCompleted?.(p.spawnToken) === true);
      const resultReleased = [...messages.values()].some(
        row => row.from === checked.parent.id && row.kind === 'result' && row.capacityReleased === true && !row.resumedBy,
      );
      const resuming = childEnded || assignmentNonActive || resultReleased;
      await deps.beforeResume?.({ parent: verified.parent, verified, child: checked.parent, childVerified: checked, kind, resuming });
      assertOpen();
      if (command && p.spawnToken) {
        if (command.reopenFromAttempt !== undefined) {
          if (!deps.reopenAssignment) fail(503, 'dispatcher-unavailable');
          const result = await deps.reopenAssignment({
            spawnToken: p.spawnToken, childSessionId: checked.parent.id, commandId: command.id,
            planId: command.targetPlanId, taskId: command.targetTaskId, expectedAttempt: command.reopenFromAttempt,
            reason: command.summary, verified, fromCommunication: true,
          });
          if (!result?.reopened) fail(409, 'reopen-not-applied');
          assertOpen();
        } else if (!p.dispatchId && childEnded && checked.parent.sessionFile && deps.resumeSession) {
          const prior = deps.getSession(checked.parent.id);
          if (!prior?.workerExit?.launchId || prior.workerExit.launchId !== prior.launchId || prior.live || prior.pid
              || prior.sessionFile !== checked.parent.sessionFile || researchProvenanceOf(prior)?.spawnToken !== p.spawnToken) fail(409, 'resume-predecessor-unconfirmed');
          if ([...messages.values()].some(m => m.to === prior.id && (m.directReleasePending || m.directLaunchId && !m.resumeAppliedAt && !m.directRefusedAt && !m.directConflictAt))) fail(409,'resume-outcome-unknown');
          const launchId = randomUUID();
          await deps.activateSession?.(p.spawnToken, { allowExited: true, session: prior });
          try {
            assertOpen();
            persist({ ...command, directLaunchId: launchId, priorLaunchId: prior.launchId, directToken: p.spawnToken });
          } catch (error) { await deps.releaseSession?.(p.spawnToken); throw error; }
          const resumed = await deps.resumeSession(prior, { spawnToken: p.spawnToken, launchId });
          if (resumed?.notStarted === true && resumed.success === false) {
            const refused = persist({ ...messages.get(command.id), directRefusedAt: now().toISOString(), directNotStarted:true, directReleasePending:true });
            await settleDirectRefusal(refused);
            fail(502,'resume-failed');
          }
          if (resumed?.success !== true || !directRegistered(messages.get(command.id))) fail(409,'resume-outcome-unknown');
          assertOpen();
        }
      }
    }
  }
  async function settleDirectRefusal(row) {
    if (!row.directReleasePending) return row;
    await deps.releaseSession?.(row.directToken);
    return persist({...row,directReleasePending:false});
  }
  function directRegistered(row) {
    const current = deps.getSession(row.to);
    return !!row.directLaunchId && current?.launchId === row.directLaunchId && current.live === true
      && current.nativeRegistrationConfirmed === true && !current.workerExit && researchProvenanceOf(current)?.spawnToken === row.directToken;
  }
  function finishDirectResume(row) {
    if (row.directConflictAt) fail(409,'reply-conflict');
    if (!row.directRegisteredAt && !directRegistered(row)) fail(409,'resume-outcome-unknown');
    const request = row.replyTo && messages.get(row.replyTo);
    if (row.replyTo && (!request || request.kind !== 'request' || !sameScope(row,request)
        || request.to !== row.from || request.from !== row.to || (request.resolvedBy && request.resolvedBy !== row.id))) {
      persist({...row,directConflictAt:now().toISOString()});
      fail(409,'reply-conflict');
    }
    // Preserve registration before resolving anything. The worker may exit
    // between the request write and the final reply write.
    if (!row.directRegisteredAt) row = persist({...row,directRegisteredAt:now().toISOString()});
    for (const id of row.resumes ?? []) {
      const result = messages.get(id);
      if (result && !result.resumedBy && result.spawnToken === row.directToken && sameScope(result,row)) persist({...result,resumedBy:row.id});
    }
    if (request && !request.resolvedBy) persist({...request,resolvedBy:row.id,processedAt:now().toISOString()});
    const applied = persist({...row,downwardPending:false,resumeAppliedAt:now().toISOString()});
    deps.harvestFinding?.(scopeOf(applied),findingFromMessage(applied));
    return applied;
  }
  async function deliver() {
    if (disposed) return;
    for (const row of messages.values()) {
      if (row.directReleasePending) {
        try { await settleDirectRefusal(row); } catch { /* retry the same release, not a new launch */ }
        continue;
      }
      if (!row.directLaunchId || !row.downwardPending || row.directRefusedAt || row.directConflictAt) continue;
      try {
        const current = deps.getSession(row.to);
        if (row.directRegisteredAt || directRegistered(row)) {
          finishDirectResume(row);
        } else if (current?.workerExit?.launchId === row.directLaunchId && current.launchId === row.directLaunchId
            && !current.live && !current.pid && researchProvenanceOf(current)?.spawnToken === row.directToken) {
          await deps.releaseSession?.(row.directToken);
          persist({ ...row, directRefusedAt:now().toISOString(), directExit:current.workerExit });
        }
      } catch { /* Retry only unfinished rows, never stall unrelated mailboxes. */ }
    }
    bindReplacements();
    refreshPeerMessages();
    for (let saved of messages.values()) {
      if (disposed) return;
      // Releasing an already authenticated exact-token result is cleanup, not
      // renewed participation. Repair it even if the former parent was removed
      // or no notification transport is available.
      try { saved = await settleResultRelease(saved); } catch { continue; }
      if (!deps.notifyParent) continue;
      // Checkpoints stay durable for status views without starting a model turn.
      if (saved.kind === 'progress' && !isPeer(saved) || saved.kind === 'result' && saved.status === 'partial' || saved.assignmentReported === true) continue;
      // A durable resume intent is not permission to deliver before capacity
      // admission succeeds. A retry with the same requestId repairs this intent.
      if (saved.downwardPending || (saved.resumes?.length && !saved.resumeAppliedAt)) continue;
      if (saved.deliveredAt || saved.processedAt || saved.resolvedBy || saved.expiredAt) continue;
      if (saved.lastSentAt && now().getTime() - Date.parse(saved.lastSentAt) < 30_000) continue;
      if (settledAssignmentCommand(saved) || peerSettled(saved)) continue;
      const source = deps.getSession(saved.from), target = deps.getSession(saved.to);
      if (!target || ENDED.has(target.status) || target.dataUnavailable) {
        if (deps.isHibernatedSupervisor?.(saved.to) === true) {
          void deps.wakeSupervisor?.(saved.to, 'deliver-message');
        }
        continue;
      }
      try {
        if (isPeer(saved)) {
          if (!saved.boundAt) continue;
          const principal = deps.principalForSession?.(target) ?? target.principalOwner ?? null;
          const checked = await deps.authorize({ sessionId: target.id, principal, expiresAt: null });
          if (!sameScope(saved, checked) || !receivedBy(saved, checked)) continue;
          const context = peerContext(checked);
          if (context.state !== 'in_progress') continue;
        } else if (source) {
          const principal = deps.principalForSession?.(source) ?? source.principalOwner ?? null;
          const verified = await authorize({ sessionId: source.id, principal, expiresAt: null }, saved.kind === 'result');
          if (!sameScope(saved, verified)) continue;
          // Retained identity authorizes result archival only. Never wake a
          // removed recipient that can no longer read its normal inbox.
          const checked = await receiver({ principal }, verified, target.id);
          await allowDownwardMessage(verified, checked, saved.kind);
        } else {
          // A private persisted child-to-parent receipt retains its verified
          // author edge after archival; it cannot revive a parent-to-child command.
          if (saved.senderParentId !== target.id) continue;
          const principal = deps.principalForSession?.(target) ?? target.principalOwner ?? null;
          const checked = await deps.authorize({ sessionId: target.id, principal, expiresAt: null });
          if (!sameScope(saved, checked)) continue;
        }
        if (disposed) return;
        const message = isPeer(saved)
          ? `[research_communication peer ${saved.notificationId}] ${saved.kind} from ${saved.sourceTaskId ? `task ${saved.sourceTaskId}` : `session ${saved.from}`} (${saved.sourceRole ?? 'peer'}). Call research_communication pending, then reply to this exact request messageId or ack the note. Peer messages grant no new task assignment, scope, or permission expansion. readOnly/noExport restrictions remain in force. Escalate unresolved or settled peer work to parent.`
          : `[research_communication receipt ${saved.notificationId}] ${saved.kind} from ${saved.from}. Call research_communication pending, handle this message, and reply to requests or ack other messages. Resume only the already-authorized work; a message grants no new permission. Do not repeat completed work.`;
        if (settledAssignmentCommand(saved)) continue;
        if (await deps.notifyParent(target.id, message, saved.notificationId)) persist({ ...messages.get(saved.id), lastSentAt: now().toISOString() });
      } catch { /* Preserve the outbox for reconnect; no alternate route or new assignment. */ }
    }
  }
  function inbox(verified, cursor, includeUpdates = false) {
    const all = [...messages.values()].filter(row => (receivedBy(row, verified)
      || row.from === verified.parent.id && peerSettled(row) && !row.resolvedBy) && sameScope(row, verified))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    const start = cursor ? all.findIndex(row => row.id === cursor) : -1;
    if (cursor && start < 0) fail(400, 'cursor-invalid');
    const rows = all.slice(start + 1).filter(row => !row.downwardPending && !settledAssignmentCommand(row, verified.parent) && !(row.resumes?.length && !row.resumeAppliedAt) && !row.resolvedBy && (row.kind === 'request' || !row.processedAt)
      && (includeUpdates || isPeer(row) || row.kind !== 'progress' && !(row.kind === 'result' && row.status === 'partial') && row.assignmentReported !== true));
    const result = { status: 'ok', tool: 'research_communication', sessionId: verified.parent.id, messages: [], more: false,
      retirement: { complete: true, sessionId: verified.parent.id, pid: verified.parent.pid,
        reportId: [...messages.values()].find(row => row.from === verified.parent.id && sameScope(row, verified)
          && currentReport(row) && TERMINAL.has(row.status))?.id,
        formalChildren: (deps.listSessions?.() ?? []).filter(child => {
          const p = researchProvenanceOf(child);
          return p?.parentSessionId === verified.parent.id && p.charterHash === verified.charterHash && p.adoptionId === verified.adoptionId && (!ENDED.has(child.status) || (child.dataUnavailable && child.live !== false));
        }).map(child => ({ id: child.id, status: child.status })),
        supervisorRequests: [...messages.values()].filter(row => sameScope(row, verified) && !peerSettled(row) && row.kind === 'request' && !row.resolvedBy && !settledAssignmentCommand(row, deps.getSession(row.to))
          && (row.from === verified.parent.id || receivedBy(row, verified))).map(row => row.id) } };
    if (result.retirement.formalChildren.length > 16 || result.retirement.supervisorRequests.length > 16) {
      result.retirement.complete = false;
      result.retirement.formalChildren = result.retirement.formalChildren.slice(0, 16);
      result.retirement.supervisorRequests = result.retirement.supervisorRequests.slice(0, 16);
    }
    for (const row of rows) {
      result.messages.push(projection(row));
      if (Buffer.byteLength(JSON.stringify(result)) > INBOX_BYTES - 256) {
        result.messages.pop(); result.more = true;
        result.nextCursor = result.messages.at(-1)?.id;
        break;
      }
    }
    if (includeUpdates) {
      const context = deps.getMainPeerContext?.(verified) ?? deps.getPeerContext?.(verified.parent.id, verified);
      const crossPlanPeers = context?.crossPlanPeers ?? [];
      result.crossPlanPeers = [];
      for (const { planId, taskId, sessionId, role, state } of crossPlanPeers.slice(0, 32)) {
        result.crossPlanPeers.push({ planId, taskId, sessionId, role, state });
        if (Buffer.byteLength(JSON.stringify(result)) <= INBOX_BYTES - 256) continue;
        result.crossPlanPeers.pop(); break;
      }
      result.omittedCrossPlanPeers = crossPlanPeers.length - result.crossPlanPeers.length;
    }
    return result;
  }
  async function handle(input) {
    const verified = await actor(input), body = input.body;
    const sourceRequired = input.requireNativeSource && researchProvenanceOf(verified.parent)?.parentSessionId
      && (body.action === 'report' || body.action === 'ack' || body.kind === 'request');
    const checkSource = () => {
      if (!sourceRequired) return;
      const source = input.nativeSource, current = deps.getSession(verified.parent.id);
      if (!source?.launchId || source.sessionId !== verified.parent.id || source.launchId !== verified.parent.launchId
          || current?.launchId !== source.launchId || current.pid !== source.pid || !current.live
          || current.nativeRegistrationConfirmed !== true) fail(409,'source-mismatch');
    };
    checkSource();
    const allowed = new Set(['sessionId', 'action', 'requestId', 'to', 'kind', 'summary', 'evidence', 'messageId', 'status', 'cursor',
      'intent', 'crossPlan', 'limit', 'title', 'category', 'tags', 'disputes', 'supersedes', 'evidenceManifestDigest', 'evidenceCheckedAt', 'missingEvidence', 'reportAttempt', 'originKind', 'originScope', 'sinceVersion']);
    if (Object.keys(body).some(key => !allowed.has(key))) fail(400, 'unknown-field');
    if (body.action === 'blackboard') {
      if (body.limit !== undefined && (!Number.isSafeInteger(body.limit) || body.limit < 1 || body.limit > 50)) fail(400, 'limit-invalid');
      if (body.sinceVersion !== undefined && (!Number.isSafeInteger(body.sinceVersion) || body.sinceVersion < 0)) fail(400, 'limit-invalid');
      if (!deps.blackboard) fail(503, 'blackboard-unavailable');
      if (body.sinceVersion !== undefined && typeof deps.blackboard.checkChanges === 'function') {
        const delta = deps.blackboard.checkChanges(verified, body.sinceVersion, { limit: body.limit });
        if (delta.status === 'read_failed') {
          return { status: 'ok', blackboardStatus: 'read_failed', ...delta };
        }
        return { status: 'ok', blackboardStatus: delta.empty ? 'empty' : 'ok', ...delta };
      }
      try {
        const snap = deps.blackboard.snapshot(verified, body.limit, INBOX_BYTES - 128);
        return { status: 'ok', blackboardStatus: snap.counts.total === 0 ? 'empty' : 'ok', ...snap };
      } catch (err) {
        return {
          status: 'ok',
          blackboardStatus: 'read_failed',
          error: err?.code ?? err?.message ?? 'research-blackboard-read-failed',
          entries: [],
          version: null,
          versionHash: null,
          hint: 'Blackboard read failed; do not assume no entries exist.',
        };
      }
    }
    const p = researchProvenanceOf(verified.parent);
    if (body.action === 'publish_finding') {
      if (!deps.blackboard) fail(503, 'blackboard-unavailable');
      const entry = deps.blackboard.publish(verified, { sessionId: verified.parent.id, role: p?.role ?? 'main', planId: p?.dispatchId, taskId: p?.taskId }, body);
      const result = { status: 'ok', entry };
      return Buffer.byteLength(JSON.stringify(result)) < INBOX_BYTES - 128 ? result : { status: 'ok', entry: { ...entry, evidence: [] } };
    }
    bindReplacements();
    refreshPeerMessages();
    if (['pending', 'status'].includes(body.action)) return inbox(verified, body.cursor, body.action === 'status');
    if (body.action === 'ack') {
      const saved = messages.get(body.messageId);
      if (!saved || !receivedBy(saved, verified) || !sameScope(saved, verified)) fail(404, 'message-not-found');
      if (!saved.processedAt) persist({ ...saved, processedAt: now().toISOString(),
        ...(sourceRequired ? {ackSource:structuredClone(input.nativeSource)} : {}) });
      return { status: 'ok', tool: 'research_communication', acknowledged: saved.id, replyRequired: saved.kind === 'request' && !saved.resolvedBy && !peerSettled(saved) };
    }
    if (!['send', 'reply', 'report'].includes(body.action) || !ID.test(body.requestId ?? '') || !text(body.summary, 16000)) fail(400, 'message-invalid');
    if (body.intent !== undefined && !INTENTS.includes(body.intent)) fail(400, 'intent-invalid');
    if (body.crossPlan !== undefined && typeof body.crossPlan !== 'boolean') fail(400, 'cross-plan-invalid');
    const evidence = body.evidence ?? [];
    if (!Array.isArray(evidence) || evidence.length > 16 || evidence.some(file => !text(file, 1024)
        || path.isAbsolute(file) || file.startsWith('\\') || file.split(/[\\/]/).includes('..'))) fail(400, 'evidence-invalid');
    const id = 'message-' + hash(JSON.stringify([scopeOf(verified), verified.parent.id, body.requestId])).slice(0, 48);
    let existing = messages.get(id);
    let original;
    if (body.action === 'reply') {
      original = messages.get(body.messageId);
      const replay = existing?.replyTo === body.messageId && existing?.reopenFromAttempt !== undefined && original?.to === verified.parent.id;
      if (!original || original.kind !== 'request' || (!replay && !receivedBy(original, verified)) || !sameScope(original, verified)) fail(404, 'request-not-found');
    }
    if (['peers', 'all-peers'].includes(body.to) && body.action === 'reply') fail(403, 'relationship-invalid');
    if (body.action === 'report' && (!p?.parentSessionId || !ID.test(p.spawnToken ?? ''))) fail(400, 'parent-required');
    if (body.action === 'report' && body.to !== undefined && body.to !== 'parent' && body.to !== p.parentSessionId) fail(403, 'report-parent-required');
    const kind = body.action === 'report' ? 'result' : body.action === 'reply' ? 'reply' : body.kind ?? 'progress';
    if (!['progress', 'request', 'decision', 'reply', 'result'].includes(kind)
        || body.action === 'send' && ['reply', 'result'].includes(kind)) fail(400, 'kind-invalid');
    if (body.action === 'send' && ['peers', 'all-peers'].includes(body.to)) return broadcastPeers(input, verified, body.to, kind, evidence);
    const target = original?.from ?? (body.to && body.to !== 'parent' ? body.to : p?.parentSessionId);
    if (!target) fail(400, 'parent-required');
    if (typeof target !== 'string' || !/^[A-Za-z0-9_-]{1,128}(?::[A-Za-z0-9_-]{1,128})?$/.test(target)) fail(400, 'recipient-invalid');
    const fingerprint = hash(JSON.stringify([scopeOf(verified), verified.parent.id, target, kind, body.summary, evidence, body.status ?? null, original?.id ?? null,
      ...(body.reportAttempt ? [body.reportAttempt] : []), ...(body.intent ? [body.intent] : [])]));
    const committed = existing?.reopenFromAttempt !== undefined && peerTask(existing.targetPlanId, existing.targetTaskId);
    if (existing?.replacedSessionId || (committed && committed.reopenCommandId === id && committed.reportAttempt === existing.targetAttempt
        && committed.parentSessionId === verified.parent.id && (!committed.sessionId || committed.sessionId !== target))) {
      if (existing.fingerprint !== fingerprint || (existing.replacedSessionId ?? existing.to) !== target) fail(409, 'request-conflict');
      if (original?.resolvedBy && original.resolvedBy !== id) fail(409, 'reply-conflict');
      await deliver();
      return { status: 'ok', tool: 'research_communication', message: projection(messages.get(id)), persisted: true };
    }
    const targetSession = deps.getSession(target) ?? (deps.history?.() ?? []).find(row => row.id === target), targetProvenance = researchProvenanceOf(targetSession);
    const parentAddressed = !original && (body.to === undefined || body.to === 'parent');
    const sender = body.action === 'report' ? null : deps.getPeerContext?.(verified.parent.id, verified);
    const taskAddressed = !original && !parentAddressed && sender?.peers.some(peer => peer.taskId === target);
    const directEdge = parentAddressed || !taskAddressed && (target === p?.parentSessionId || targetProvenance?.parentSessionId === verified.parent.id);
    if (body.action !== 'report' && (isPeer(original) || !original && sender && !parentAddressed && (!directEdge || body.crossPlan === true))) {
      const context = peerContext(verified);
      const peer = selectPeer(context, target, body.crossPlan === true, original);
      if (peer || isPeer(original) || !directEdge) {
        if (!peer && original && peerSettled(original)) fail(409, 'peer-settled');
        const recipient = await peerReceiver(input, verified, context, peer);
        checkSource();
        const saved = savePeer(input, verified, context, recipient, kind, evidence, original);
        deps.harvestFinding?.(verified, findingFromMessage(saved));
        await deliver();
        return { status: 'ok', tool: 'research_communication', message: projection(saved), persisted: true,
          deferred: !saved.boundAt, targetState: recipient.state };
      }
    }
    const allowInactiveChild = body.action === 'send' || body.action === 'reply';
    const checked = await receiver(input, verified, target, body.action === 'report', allowInactiveChild);
    if (body.action === 'report' && !['completed', 'partial', 'blocked', 'failed'].includes(body.status)) fail(400, 'report-invalid');
    if (body.action === 'report' && body.status === 'blocked' && hasOpenParentRequest(verified.parent.id)) fail(409, 'awaiting-parent-reply');
    const resumes = ['request', 'reply', 'decision'].includes(kind) && researchProvenanceOf(checked.parent)?.parentSessionId === verified.parent.id
      ? [...messages.values()].filter(row => row.from === target && row.kind === 'result' && !row.resumedBy).map(row => row.id) : [];
    if (existing && existing.fingerprint !== fingerprint) fail(409, 'request-conflict');
    if (original?.resolvedBy && original.resolvedBy !== id) fail(409, 'reply-conflict');
    if (original && [...messages.values()].some(m => m.id !== id && m.replyTo === original.id && m.directLaunchId
        && m.downwardPending && !m.directRefusedAt && !m.directConflictAt)) fail(409,'reply-conflict');
    const targetRef = researchProvenanceOf(checked.parent);
    const downward = ['request', 'reply', 'decision'].includes(kind) && targetRef?.parentSessionId === verified.parent.id;
    let fence = {};
    if (kind === 'request' && target === p?.parentSessionId && p.dispatchId && p.taskId) {
      const source = peerTask(p.dispatchId, p.taskId);
      if (source?.state !== 'in_progress' || source.sessionId !== verified.parent.id || !Number.isSafeInteger(source.reportAttempt)
          || (body.reportAttempt === undefined ? 0 : body.reportAttempt) !== source.reportAttempt
          || (existing && (existing.sourceAttempt ?? 0) !== source.reportAttempt)) fail(409, 'request-attempt-mismatch');
      fence.sourceAttempt = source.reportAttempt;
    }
    if (downward && !existing && targetRef.dispatchId && targetRef.taskId) {
      const task = peerTask(targetRef.dispatchId, targetRef.taskId);
      if (!task || !Number.isSafeInteger(task.reportAttempt) || (task.sessionId && task.sessionId !== target)) fail(409, 'reopen-target-unavailable');
      if (original && original.sourcePlanId && (original.sourceAttempt ?? 0) !== task.reportAttempt) fail(409, 'request-attempt-mismatch');
      const inactive = TERMINAL.has(task.rawStatus) || task.rawStatus === 'recovery-required';
      fence = inactive ? { reopenFromAttempt: task.reportAttempt, targetAttempt: task.reportAttempt + 1 } : { targetAttempt: task.reportAttempt };
    }
    if (kind === 'result' && !existing) {
      const terminal = [...messages.values()].find(row => currentReport(row) && row.spawnToken === p.spawnToken && TERMINAL.has(row.status));
      if (terminal && terminal.fingerprint !== fingerprint) fail(409, 'terminal-report-conflict');
      existing ??= terminal;
    }
    const assignmentReport = body.action === 'report' && p?.dispatchId && p?.taskId;
    const reportAttempt = body.reportAttempt === undefined ? 0 : body.reportAttempt;
    if (assignmentReport && body.status === 'partial') {
      const targetTask = deps.getPeerTask?.({ planId: p.dispatchId, taskId: p.taskId });
      if (!targetTask || targetTask.state !== 'in_progress' || targetTask.sessionId !== verified.parent.id || targetTask.reportAttempt !== reportAttempt) {
        fail(409, 'research-dispatch-report-attempt-mismatch');
      }
    }
    const assignmentReported = assignmentReport && TERMINAL.has(body.status);
    const completing = !existing && body.action === 'report' && body.status === 'completed';
    if (completing && assignmentReported && childrenPending(verified, true)) fail(409, 'children-pending');
    if (assignmentReported) {
      if (!deps.reportAssignment) fail(503, 'dispatcher-unavailable');
      await deps.reportAssignment({ ...input, body: {
        sessionId: verified.parent.id, action: 'report', status: body.status, summary: body.summary, evidence,
        ...(body.reportAttempt !== undefined ? { reportAttempt: body.reportAttempt } : {}),
        ...(body.evidenceManifestDigest !== undefined ? { evidenceManifestDigest: body.evidenceManifestDigest } : {}),
        ...(body.evidenceCheckedAt !== undefined ? { evidenceCheckedAt: body.evidenceCheckedAt } : {}),
        ...(body.missingEvidence !== undefined ? { missingEvidence: body.missingEvidence } : {}),
      } });
      assertOpen();
    }
    const saveMessage = resolved => {
      assertOpen(); checkSource();
      if (completing && !assignmentReported && childrenPending(verified, false, resolved)) fail(409, 'children-pending');
      const releasesCapacity = kind === 'result' && TERMINAL.has(body.status) && !childrenRunning(verified);
      return persist({ schema: SCHEMA, id, ...scopeOf(verified), from: verified.parent.id, to: target, senderParentId: p?.parentSessionId,
      kind, summary: body.summary, evidence, ...(body.status ? { status: body.status } : {}),
      ...(body.intent ? { intent: body.intent } : {}),
      sourceRole: p?.role ?? 'main', targetRole: researchProvenanceOf(checked.parent)?.role ?? 'main',
      sourcePlanId: p?.dispatchId, sourceTaskId: p?.taskId,
      targetPlanId: researchProvenanceOf(checked.parent)?.dispatchId, targetTaskId: researchProvenanceOf(checked.parent)?.taskId,
      ...(sourceRequired ? {nativeSource:structuredClone(input.nativeSource)} : {}),
      ...(assignmentReported ? { assignmentReported: true } : {}),
      ...(assignmentReport ? { reportAttempt } : {}),
      ...(original ? { replyTo: original.id } : {}), ...(kind === 'result' ? { spawnToken: p.spawnToken, capacityReleased: releasesCapacity, ...(releasesCapacity ? { capacityReleasePending: true } : {}) } : {}),
      ...fence, ...(downward ? { downwardPending: true } : {}),
      ...(resumes.length ? { resumes } : {}),
      fingerprint, notificationId: 'research-message-' + id, createdAt: now().toISOString() });
    };
    let saved = existing ?? (completing && !assignmentReported
      ? (deps.commitWithChildren ? await deps.commitWithChildren(verified, saveMessage) : saveMessage(await deps.childrenResolved?.(verified)))
      : saveMessage());
    if (assignmentReported && saved.assignmentReported !== true) saved = persist({ ...saved, assignmentReported: true });
    if (saved.downwardPending && saved.directNotStarted) {
      // Only a positively refused launch may be retried under the same command.
      saved = await settleDirectRefusal(saved);
      const prior = deps.getSession(saved.to);
      if (prior?.workerExit?.launchId !== saved.priorLaunchId || prior.launchId !== saved.priorLaunchId
          || prior.live || prior.pid || researchProvenanceOf(prior)?.spawnToken !== saved.directToken) fail(409,'resume-predecessor-unconfirmed');
      saved = persist({...saved, refusedLaunchId:saved.directLaunchId, directLaunchId:undefined, directRefusedAt:undefined, directNotStarted:undefined});
    }
    if (saved.downwardPending && !saved.directLaunchId) {
      await allowDownwardMessage(verified, checked, kind, saved);
      saved = messages.get(saved.id);
      assertOpen();
    }
    if (saved.downwardPending && saved.directLaunchId) saved = finishDirectResume(saved);
    if ((saved.downwardPending || saved.resumes?.length) && !saved.resumeAppliedAt) {
      const token = targetRef?.spawnToken;
      if (token && !saved.directLaunchId && saved.targetAttempt === undefined && saved.resumes?.some(reportId => messages.get(reportId)?.capacityReleased === true)) {
        await deps.activateSession?.(token, { allowExited: ENDED.has(checked.parent.status), session: checked.parent });
      }
      assertOpen();
      for (const reportId of saved.resumes ?? []) {
        const record = messages.get(reportId);
        if (record && !record.resumedBy) persist({ ...record, resumedBy: saved.id });
      }
      saved = persist({ ...messages.get(saved.id), downwardPending: false, resumeAppliedAt: now().toISOString() });
    }
    bindReplacements();
    saved = messages.get(saved.id);
    if (!saved.directLaunchId && saved.reopenFromAttempt === undefined && !settledAssignmentCommand(saved)) deps.harvestFinding?.(verified, findingFromMessage(saved));
    if (original && !messages.get(original.id)?.resolvedBy && !settledAssignmentCommand(saved)) persist({ ...original, resolvedBy: id, processedAt: now().toISOString() });
    saved = await settleResultRelease(saved);
    await deliver();
    return { status: 'ok', tool: 'research_communication', message: projection(messages.get(saved.id)), persisted: true,
      ...(kind === 'result' ? { reportReceipt: { id: saved.id, sessionId: saved.from, parentSessionId: saved.to,
        ...(saved.reportAttempt !== undefined ? { reportAttempt: saved.reportAttempt } : {}),
        adoptionId: saved.adoptionId, charterHash: saved.charterHash, status: saved.status, persisted: true } } : {}) };
  }
  return {
    handle: input => serial(() => handle(input)), tick: () => serial(deliver),
    bindDeferredPeerMessages: ({ planId, taskId, sessionId }) => serial(async () => {
      const task = peerTask(planId, taskId);
      if (task?.sessionId !== sessionId || task.state !== 'in_progress') return;
      await deliver();
    }),
    expireDeferredPeerMessages: ({ planId, taskId }) => serial(async () => {
      if (peerTask(planId, taskId)?.state !== 'ended') return;
      refreshPeerMessages();
    }),
    acknowledgeReceipt: (sessionId, promptId) => serial(async () => {
      const saved = [...messages.values()].find(row => row.to === sessionId && (!isPeer(row) || row.boundAt) && row.notificationId === promptId);
      if (saved && !settledAssignmentCommand(saved) && !saved.deliveredAt) persist({ ...saved, deliveredAt: now().toISOString() });
    }),
    isCompleted: token => [...messages.values()].some(row => currentReport(row) && row.spawnToken === token && row.capacityReleased === true && row.capacityReleasePending !== true),
    completedAt: token => {
      let latest = null;
      for (const row of messages.values()) {
        if (!currentReport(row) || row.spawnToken !== token || row.capacityReleased !== true || row.capacityReleasePending === true) continue;
        const ts = Date.parse(row.capacityReleaseAppliedAt ?? row.createdAt ?? '');
        if (Number.isFinite(ts) && (latest === null || ts > latest)) latest = ts;
      }
      return latest;
    },
    hasOpenRequests: sessionId => [...messages.values()].some(row => row.kind === 'request' && !row.resolvedBy && !row.expiredAt && !peerSettled(row) && (row.from === sessionId || row.to === sessionId) && !settledAssignmentCommand(row, deps.getSession(row.to))),
    hasOpenParentRequest,
    clearTerminalReport: (spawnToken, reopenedById) => clearTerminalReport(spawnToken, reopenedById),
    listFindings: scope => [...messages.values()].filter(row => {
      if (!sameScope(row, scope) || typeof row.summary !== 'string' || !row.summary.trim() || !row.createdAt) return false;
      const report = row.kind === 'result' && TERMINAL.has(row.status) && !row.assignmentReported;
      if (!report && row.kind !== 'decision' && row.intent !== 'conclusion') return false;
      return !settledAssignmentCommand(row);
    }).map(row => {
      const p = scopedProvenance(row, row.from);
      return findingFromMessage({ ...row, sourceRole: row.sourceRole ?? p?.role, sourcePlanId: isPeer(row) ? sourceEndpoint(row).planId : row.sourcePlanId ?? p?.dispatchId,
        sourceTaskId: row.sourceTaskId ?? p?.taskId });
    }).filter(Boolean),
    listForScope: ({ cwd, ownerKey, limit = 60 }) => [...messages.values()]
      .filter(row => row.cwd === cwd && row.ownerKey === ownerKey)
      .sort((a, b) => Date.parse(a.createdAt ?? 0) - Date.parse(b.createdAt ?? 0))
      .slice(-Math.max(1, Math.min(200, Number(limit) || 60)))
      .map(row => {
        const source = scopedProvenance(row, row.from), target = scopedProvenance(row, row.to);
        const targetRole = row.targetRole ?? (isPeer(row) ? peerTask(row.targetPlanId, row.targetTaskId)?.role : target?.role);
        return {
          id: row.id,
          from: row.from,
          to: row.to,
          kind: row.kind,
          ...(row.status ? { status: row.status } : {}),
          intent: row.intent ?? null, crossPlan: row.edgeKind === 'cross-plan-peer',
          edgeKind: isPeer(row) ? row.edgeKind : 'parent-child',
          ...(row.broadcast === true ? { broadcast: true } : {}),
          sourceTaskId: row.sourceTaskId ?? source?.taskId ?? null,
          targetTaskId: row.targetTaskId ?? (isPeer(row) ? null : target?.taskId ?? null),
          sourceRole: row.sourceRole ?? source?.role ?? null,
          targetRole: targetRole ?? null,
          sourcePlanId: (isPeer(row) ? sourceEndpoint(row).planId : row.sourcePlanId ?? source?.dispatchId) ?? null,
          targetPlanId: row.targetPlanId ?? (isPeer(row) ? null : target?.dispatchId ?? null),
          summary: row.summary,
          evidence: Array.isArray(row.evidence) ? row.evidence.slice(0, 8) : [],
          resolved: !!row.resolvedBy,
          peerSettled: peerSettled(row),
          ...(row.replyTo ? { replyTo: row.replyTo } : {}),
          createdAt: row.createdAt,
        };
      }),
    dispose: () => { disposed = true; },
  };
}
