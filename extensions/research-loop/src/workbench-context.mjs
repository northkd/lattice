import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { buildDelegationGuidance, mergeDelegationEventRestrictions } from './delegation-policy.mjs';
import { getActiveRouterDecision } from './dispatch-router-state.mjs';
import { readResearchCharterBinding } from './charter-binding.mjs';
import { researchHostPaths } from './research-host-paths.mjs';
import { evaluateClaimEffectiveState } from './ledger.mjs';
import {
  detectOneTimeGrantFlag,
  isOneTimePermissionGrant,
  issueOneTimeGrant,
  readPersistedSessionRestrictions,
  writePersistedSessionRestrictions,
} from './session-restrictions.mjs';

export const WORKBENCH_CONTEXT_SECTION = 'res_workflow_records';
/** Covers the complete memory block, including source references and omission
 * notices. The fixed record/delegation protocol outside that block is separate. */
export const WORKBENCH_MEMORY_MAX_BYTES = 8 * 1024;
const HISTORY_PREVIEW_MAX_BYTES = 1024;
const LEDGER_TAIL_MAX_BYTES = 16 * 1024;
const STATE_SOURCE = '.pi/research-loop/state.json';
const MEMORY_END = '【Research Memory end】';
const STAGES = new Set(['1-idea', '2-experiment', '3-review', '4-summary', '5-writing']);
const HASH = /^sha256:[a-f0-9]{64}$/;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
const digest = value => createHash('sha256').update(value).digest('hex');
const charterDigest = value => 'sha256:' + digest(JSON.stringify(value));

function canonical(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || path.resolve(file) !== file || fs.realpathSync(file) !== file) throw new Error('unsafe context path');
  return file;
}

/** Context metadata never follows symlinks, blocks on FIFOs or accepts torn records. */
function readJson(file, maximum = 128 * 1024) {
  canonical(file);
  let fd;
  try {
    const before = fs.lstatSync(file);
    if (!before.isFile() || before.isSymbolicLink() || before.size > maximum || before.nlink !== 1) throw new Error('unsafe context file');
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.ino !== before.ino || opened.dev !== before.dev || opened.size > maximum) throw new Error('changed context file');
    const buffer = Buffer.alloc(opened.size + 1);
    let count = 0;
    while (count < buffer.length) { const read = fs.readSync(fd, buffer, count, buffer.length - count, null); if (!read) break; count += read; }
    const bytes = buffer.subarray(0, count), raw = bytes.toString('utf8');
    const after = fs.fstatSync(fd), named = fs.lstatSync(file);
    const stamp = stat => JSON.stringify([stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs, stat.mode, stat.nlink]);
    if (count !== opened.size || count > maximum || !Buffer.from(raw).equals(bytes) || stamp(before) !== stamp(after) || stamp(after) !== stamp(named) || fs.realpathSync(file) !== file) throw new Error('changed context file');
    const value = JSON.parse(raw);
    if (!object(value)) throw new Error('invalid context record');
    return value;
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

function sessionHeader(file) {
  canonical(file);
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1) throw new Error('unsafe session header');
    const buffer = Buffer.alloc(16 * 1024);
    const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
    const end = buffer.indexOf(10, 0);
    if (end < 0 || end >= read) throw new Error('incomplete session header');
    const header = JSON.parse(buffer.subarray(0, end).toString('utf8'));
    const named = fs.lstatSync(file);
    if (named.isSymbolicLink() || named.ino !== info.ino || named.dev !== info.dev || !object(header) || header.type !== 'session') throw new Error('changed session header');
    return header;
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

function joined(value, cwd) {
  return object(value) && value.canonicalCwd === cwd && typeof value.joinedAt === 'string' && Number.isFinite(Date.parse(value.joinedAt)) && ['manual', 'adoption', 'spawn'].includes(value.via);
}

function readTailLedgerEntries(cwd) {
  let fd;
  try {
    const candidates = [path.join(cwd, 'ledger.jsonl'), path.join(cwd, '.pi', 'research-loop', 'ledger.jsonl')];
    let file = null;
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) { file = canonical(candidate); break; }
    }
    if (!file) return [];
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const before = fs.fstatSync(fd);
    if (!before.isFile() || before.nlink !== 1) return [];
    const start = Math.max(0, before.size - LEDGER_TAIL_MAX_BYTES);
    const buffer = Buffer.alloc(before.size - start);
    let count = 0;
    while (count < buffer.length) {
      const read = fs.readSync(fd, buffer, count, buffer.length - count, start + count);
      if (!read) break;
      count += read;
    }
    const after = fs.fstatSync(fd), named = fs.lstatSync(file);
    if (count !== buffer.length || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || named.isSymbolicLink() || named.ino !== before.ino || named.dev !== before.dev) return [];
    let raw = buffer.toString('utf8');
    if (start > 0) raw = raw.includes('\n') ? raw.slice(raw.indexOf('\n') + 1) : '';
    return raw.trim().split('\n').filter(Boolean).flatMap(line => {
      try {
        const item = JSON.parse(line);
        return object(item) ? [item] : [];
      } catch { return []; }
    });
  } catch { return []; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

function detectPendingShardNotices(entries, state = null) {
  const byGroup = new Map();
  const frozenManifests = state?.experimentManifests && typeof state.experimentManifests === 'object' ? state.experimentManifests : {};
  for (const item of entries) {
    const expId = typeof item?.experimentId === 'string' && item.experimentId.trim() ? item.experimentId.trim() : null;
    const repId = typeof item?.replicateId === 'string' && item.replicateId.trim() ? item.replicateId.trim() : null;
    const gid = expId ? (repId ? `${expId}:${repId}` : expId) : (item?.shardGroupId ?? null);
    if (!gid) continue;
    const g = byGroup.get(gid) ?? { label: gid, experimentId: expId, total: item.totalShards ?? 0, shards: new Map(), conflicts: [] };
    if (Number.isInteger(item.totalShards) && item.totalShards > g.total) g.total = item.totalShards;
    const shardId = item.shardId ?? item.shardRef ?? `shard-${item.shardIndex ?? '?'}`;
    const exitedCleanly = item.shardExitedCleanly !== false && item.signal !== 'error' && item.signal !== 'blocked';
    const verified = item.receiptVerified === true;
    const prev = g.shards.get(shardId);
    if (prev && prev.verified && prev.exitedCleanly) {
      g.conflicts.push(shardId);
    } else {
      g.shards.set(shardId, { shardId, exitedCleanly, verified });
    }
    byGroup.set(gid, g);
  }
  const notices = [];
  for (const g of byGroup.values()) {
    const manifest = g.experimentId ? frozenManifests[g.experimentId] : null;
    const expectedIds = manifest?.frozen === true && Array.isArray(manifest.expectedShardIds) ? manifest.expectedShardIds : null;
    const list = [...g.shards.values()];
    const total = expectedIds ? expectedIds.length : Math.max(g.total, list.length);
    const exited = list.filter(s => s.exitedCleanly).length;
    const verified = list.filter(s => s.verified && s.exitedCleanly).length;
    const unverified = [
      ...list.filter(s => !s.verified || !s.exitedCleanly).map(s => s.shardId),
      ...(expectedIds ? expectedIds.filter(id => !g.shards.has(id)) : []),
    ];
    if (g.conflicts.length > 0) {
      notices.push(`作业组 ${g.label}：分片 ${[...new Set(g.conflicts)].join(', ')} 存在回执冲突，禁止覆盖或重投。`);
    } else if (total > 0 && verified < total) {
      notices.push(`作业组 ${g.label}：${exited}/${total} 正常退出，仅 ${verified}/${total} 份回执可核（待核：${unverified.join(', ') || '缺件'}）；结论待核，禁止重投。`);
    } else if (!expectedIds && g.experimentId) {
      notices.push(`作业组 ${g.label}：缺少冻结分片清单，尚不能判定完整。`);
    }
  }
  return notices;
}

// A new SDK session can persist its first user message before a tool runs.
// Remember its origin for this process only. Never infer it from a saved transcript.
const standaloneOrigins = new Map();
function managedLaunch(env) {
  return Boolean(env.PI_RESEARCH_HOST_SESSION_ID || env.PI_DASHBOARD_SPAWN_TOKEN || env.PI_DASHBOARD_BRIDGE === 'on');
}
export function rememberStandaloneStart(event, ctx, env = process.env) {
  const manager = ctx?.sessionManager;
  const file = manager?.getSessionFile?.();
  if (!file) return;
  standaloneOrigins.delete(file);
  if (!['startup', 'new'].includes(event?.reason) || managedLaunch(env)) return;
  // SDK 1.3 initializes the model and thinking level before session_start.
  // Accept only its empty or setup-only prefix, never prior conversation.
  const count = manager.getEntryCount?.();
  if (count !== 0) {
    if (count !== 1 && count !== 2) return;
    const setup = manager.getEntries?.();
    if (!Array.isArray(setup) || setup.length !== count || setup.at(-1)?.type !== 'thinking_level_change'
        || (count === 2 && setup[0]?.type !== 'model_change')) return;
  }
  const header = manager.getHeader?.();
  if (header?.type !== 'session' || header.parentSession || header.researchAssignmentRequired || !ID.test(header.id ?? '')
      || header.id !== manager.getSessionId?.() || header.cwd !== ctx.cwd || !Number.isFinite(Date.parse(header.timestamp))
      || !path.isAbsolute(file) || path.resolve(file) !== file || !file.endsWith('.jsonl')) return;
  if (fs.lstatSync(file, { throwIfNoEntry: false }) || fs.lstatSync(file.slice(0,-6) + '.meta.json', { throwIfNoEntry: false })) return;
  if (standaloneOrigins.size >= 64) standaloneOrigins.delete(standaloneOrigins.keys().next().value);
  standaloneOrigins.set(file, { id:header.id, cwd:header.cwd, timestamp:header.timestamp, version:header.version });
}

/** Diagnose membership separately from charter proof. Only ready returns authority. */
export function inspectWorkbenchRecordContext(ctx, options = {}) {
  try { return inspectContext(ctx, options); }
  catch { return { status: 'unavailable', error: 'research-workbench-proof-unavailable' }; }
}

function inspectContext(ctx, { env = process.env, privateDir = researchHostPaths({ env }).workbenchDir, hostReceiptsDir, expectedOwnerKey } = {}) {
  const notJoined = { status: 'not-joined', error: 'research-workbench-session-not-joined' };
  const cwd = canonical(ctx?.cwd);
  const sessionId = ctx?.sessionManager?.getSessionId?.();
  const sessionFile = ctx?.sessionManager?.getSessionFile?.();
  if (!ID.test(sessionId ?? '') || typeof sessionFile !== 'string' || !path.isAbsolute(sessionFile) || path.resolve(sessionFile) !== sessionFile || !sessionFile.endsWith('.jsonl')) return notJoined;
  let header, persistedHeader = true;
  try { header = sessionHeader(sessionFile); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    // Pi delays JSONL persistence until its first assistant response. The SDK's
    // own in-memory header can prove identity; prompt/body fields cannot.
    canonical(path.dirname(sessionFile));
    persistedHeader = false;
    header = ctx.sessionManager.getHeader?.();
    if (header === undefined || header === null) return { status: 'unavailable', error: 'research-workbench-proof-unavailable' };
  }
  const missingProof = { status: 'unavailable', membership: true, error: 'research-workbench-proof-unavailable' };
  if (!object(header) || header.type !== 'session' || header.id !== sessionId || header.cwd !== cwd) return header?.researchAssignmentRequired ? missingProof : notJoined;
  const sidecar = sessionFile.slice(0, -6) + '.meta.json';
  if (!fs.lstatSync(sidecar, { throwIfNoEntry: false })) {
    const origin = standaloneOrigins.get(sessionFile);
    if (header.researchAssignmentRequired || managedLaunch(env) || header.parentSession) return missingProof;
    if (persistedHeader && (!origin || Object.keys(origin).some(key => origin[key] !== header[key]))) return missingProof;
    return { ...notJoined, missingSidecar: true };
  }
  standaloneOrigins.delete(sessionFile);
  const meta = readJson(sidecar);
  if (header.researchAssignmentRequired) {
    if (!meta.researchSession && !meta.pluginRefs?.['res-workflow']?.researchSession) return missingProof;
    // A header marker only restricts access; it never authenticates membership.
    Object.assign(notJoined, missingProof);
  }
  if (meta.id !== undefined && meta.id !== sessionId || meta.cwd !== undefined && meta.cwd !== cwd || meta.originDeviceId || meta.pluginHidden === true || meta.archiveOnEnd === true || meta.driver && meta.driver !== 'pi') return notJoined;
  const persisted = meta.pluginRefs?.['res-workflow']?.resWorkflow;
  if (meta.resWorkflow !== undefined && !joined(meta.resWorkflow, cwd) || persisted !== undefined && !joined(persisted, cwd)) return notJoined;
  if (!joined(persisted ?? meta.resWorkflow, cwd)) return notJoined;
  if (persisted && meta.resWorkflow && !isDeepStrictEqual(persisted, meta.resWorkflow)) return notJoined;
  const principal = meta.principalOwner;
  if (principal !== undefined && (!object(principal) || typeof principal.iss !== 'string' || !principal.iss || typeof principal.sub !== 'string' || !principal.sub)) return notJoined;
  // Unowned local Pi sessions can belong to either historical host-local realm.
  // Both require complete host-private proof; a named principal never falls back.
  const owners = (principal ? [[principal.iss, principal.sub]] : [['host', 'inert-operator'], ['urn:pi-dashboard:local-operator', 'local-operator']]).map(owner => JSON.stringify(owner));
  if (expectedOwnerKey !== undefined && !owners.includes(expectedOwnerKey)) return notJoined;
  const results = owners.filter(ownerKey => expectedOwnerKey === undefined || expectedOwnerKey === ownerKey).map(ownerKey => ({ ownerKey, binding: readResearchCharterBinding({ privateDir, cwd, ownerKey }) }));
  const candidates = results.filter(result => ['current', 'stale'].includes(result.binding.status));
  if (candidates.length !== 1 || results.some(result => result.binding.status === 'unavailable')) return { status: 'unavailable', membership: true, error: 'research-workbench-proof-unavailable' };
  const { binding, ownerKey } = candidates[0];
  const adoptionId = binding.adoptionId, hash = binding.currentCharterHash;
  const researchSession = meta.researchSession ?? meta.pluginRefs?.['res-workflow']?.researchSession;
  const persistedSession = meta.pluginRefs?.['res-workflow']?.researchSession;
  const collaborator = object(researchSession) && researchSession.schema === 'pi-research-session.v1' && researchSession.workflowCwd === cwd && researchSession.charterHash === hash && researchSession.adoptionId === adoptionId && ID.test(researchSession.parentSessionId ?? '') && (researchSession.readOnly === undefined || researchSession.readOnly === true);
  // A stale/malformed child is not a lead. In particular its read-only assignment
  // must never disappear just because the workspace binding has been renewed.
  if (researchSession !== undefined && (!collaborator || meta.researchSession && persistedSession && !isDeepStrictEqual(meta.researchSession, persistedSession))) return { status: 'assignment-stale', membership: true, error: 'research-workbench-assignment-stale', binding };
  if (binding.status === 'stale') return { status: 'charter-stale', membership: true, error: 'research-workbench-charter-binding-stale', binding };
  const state = readJson(path.join(cwd, '.pi', 'research-loop', 'state.json'), 256 * 1024);
  if (charterDigest(state.charter) !== hash) return { status: 'unavailable', membership: true, error: 'research-workbench-proof-unavailable' };
  const blindReview = researchSession?.blindReview === true || researchSession?.role === 'blind-reader';
  const includeHistory = !collaborator && !blindReview && env?.PI_SUBAGENT_CHILD !== '1';
  const claimEvaluations = includeHistory && Array.isArray(state.claims)
    ? state.claims.map((c, index) => ({
        index,
        claim: c,
        effective: evaluateClaimEffectiveState(cwd, state, c?.id, {
          env,
          ...(hostReceiptsDir ? { hostReceiptsDir } : {}),
          verifyFiles: c?.schemaVersion === 2 && c?.acceptance?.verdict === 'accepted',
          readOnly: true,
        }),
      }))
    : [];
  const acceptedClaims = claimEvaluations
    .filter(({ effective }) => effective.internallyAccepted === true)
    .sort((a, b) => Date.parse(b.claim?.acceptance?.at ?? b.claim?.updatedAt ?? 0) - Date.parse(a.claim?.acceptance?.at ?? a.claim?.updatedAt ?? 0))
    .slice(0, 10)
    .map(({ claim }) => claim.statement);
  const disputesAndOverturns = claimEvaluations
    .filter(({ claim }) => claim?.status === 'refuted' || claim?.overturnsPremise === true || claim?.disputes)
    .map(({ claim }) => `[${claim.id}/${claim.status}] ${claim.statement}`);
  const invalidatedClaims = claimEvaluations
    .filter(({ effective }) => ['invalidated', 'unchecked', 'fault', 'superseded'].includes(effective.acceptanceStatus))
    .map(({ claim, effective }) => ({
      id: claim.id,
      statement: claim.statement,
      status: effective.acceptanceStatus,
      checkedAt: effective.evidenceCheckedAt,
      affectedPaths: effective.affectedPaths ?? [],
    }));
  const tailEntries = includeHistory ? readTailLedgerEntries(cwd) : [];
  const inFlightAndNonRepeatable = includeHistory ? detectPendingShardNotices(tailEntries, state) : [];
  const memory = {
    objective: state.charter?.objective,
    successCriteria: state.charter?.successCriteria ?? [],
    constraints: state.charter?.constraints ?? [],
    nonGoals: state.charter?.nonGoals ?? [],
    claimsCount: Array.isArray(state.claims) ? state.claims.length : 0,
    acceptedClaims,
    ...(inFlightAndNonRepeatable.length ? { inFlightAndNonRepeatable } : {}),
    ...(disputesAndOverturns.length ? { disputesAndOverturns } : {}),
    ...(invalidatedClaims.length ? { invalidatedClaims } : {}),
    recentFindings: includeHistory ? tailEntries.slice(-3).map(item => {
      const text = (value, fallback = '') => typeof value === 'string' ? value : fallback;
      return `- [${text(item.kind, '尝试')}] ${text(item.action)}: ${text(item.observed) || text(item.lesson)} (信号: ${text(item.signal, '未知')})`;
    }).join('\n') : '',
    historyPolicy: blindReview ? 'blind-isolated' : includeHistory ? 'bounded-lead-preview' : 'references-only',
  };
  const context = { ...(collaborator ? { researchSession: {
    parentSessionId: researchSession.parentSessionId, rootSessionId: researchSession.rootSessionId,
    origin: researchSession.origin, spawnToken: researchSession.spawnToken, depth: researchSession.depth,
    role: researchSession.role, readOnly: researchSession.readOnly === true,
    ...(blindReview ? { blindReview: true } : {}),
    declaredTasks: researchSession.tasks?.length ?? 0,
    // Field presence is authoritative: malformed dispatcher metadata is not a direct assignment.
    dispatcherManaged: Object.hasOwn(researchSession, 'dispatchId') || Object.hasOwn(researchSession, 'taskId') || Object.hasOwn(researchSession, 'tasks'),
  } } : {}), sessionId, adoptionId, charterHash: hash, charterRevision: state.charter.revision, stage: STAGES.has(state.stage) ? state.stage : null, memory };
  return { status: 'ready', context, binding, ownerKey };
}

/** Compatibility for readers that only consume verified execution context. */
export function readWorkbenchRecordContext(ctx, options = {}) {
  return inspectWorkbenchRecordContext(ctx, options).context ?? null;
}

export function requireWorkbenchRecordContext(ctx, options = {}, notJoinedCode = 'research-workbench-session-not-joined') {
  const result = inspectWorkbenchRecordContext(ctx, options);
  if (result.status === 'ready') return { ...result.context, cwd: result.binding.cwd, ownerKey: result.ownerKey };
  throw new Error(result.status === 'not-joined' ? notJoinedCode : result.error);
}

function utf8Prefix(value, maximum) {
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.length <= maximum) return value;
  let end = Math.max(0, maximum);
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString('utf8');
}

function memoryField(key, priority, label, value, source, count, critical = false) {
  const prefix = label + '\n';
  const criticalHint = critical ? ' 关键限制未完整展示，回查权威记录未核清前不执行相关操作。' : '';
  const notice = `\n[truncated=true; ${count === undefined ? 'field prefix only' : `list prefix only, ${count} entries total`}; read ${source} in full.${criticalHint}]`;
  const pointerText = `${prefix}[mode=pointer; pointer!=read; read ${source} in full.${criticalHint}]`;
  const full = prefix + value;
  const fullBytes = Buffer.byteLength(full);
  const pointerBytes = Buffer.byteLength(pointerText);
  const summaryMin = Buffer.byteLength(prefix + notice);
  const minimum = Math.min(fullBytes, summaryMin, pointerBytes);
  return {
    key,
    priority,
    source,
    critical,
    size: fullBytes,
    minimum,
    summaryMin,
    pointerBytes,
    render(maximum) {
      if (fullBytes <= maximum) {
        return { text: full, mode: 'full', utf8Bytes: fullBytes };
      }
      if (maximum >= summaryMin + 8) {
        const bodyBudget = maximum - summaryMin;
        const body = utf8Prefix(value, bodyBudget);
        const rendered = prefix + body + notice;
        return { text: rendered, mode: 'summary', utf8Bytes: Buffer.byteLength(rendered) };
      }
      if (maximum >= pointerBytes) {
        return { text: pointerText, mode: 'pointer', utf8Bytes: pointerBytes };
      }
      if (maximum >= 16) {
        const shortPtr = utf8Prefix(`[mode=pointer; read ${source}]`, maximum);
        return { text: shortPtr, mode: 'pointer', utf8Bytes: Buffer.byteLength(shortPtr) };
      }
      return { text: '', mode: 'omitted', utf8Bytes: 0 };
    },
  };
}

/**
 * Priority-ordered bounded memory renderer with per-field mode reporting
 * (`full` | `summary` | `pointer` | `omitted`), strictly fitting within 8192
 * UTF-8 bytes including all notices and pointers.
 *
 * Priority order:
 *   1. Objective, criteria, hard constraints & active user restrictions
 *   2. In-flight tasks & non-repeatable operations (e.g. unverified shards, no-resubmit)
 *   3. Active disputes, premise overturns, invalidated evidence & unresolved items
 *   4. Currently effective conclusions & history preview/index
 */
export function buildWorkbenchMemoryDetailed(context, memory = context?.memory ?? {}, options = {}) {
  const memSource = object(memory) ? memory : {};
  const blind = context?.blindReview === true || context?.researchSession?.blindReview === true
    || context?.researchSession?.role === 'blind-reader' || memSource.historyPolicy === 'blind-isolated';
  const child = blind || !!context?.researchSession || (options.env ?? process.env)?.PI_SUBAGENT_CHILD === '1' || memSource.historyPolicy === 'references-only';

  const header = [
    '【科研工作流深度记忆与上下文注入 (Research Memory)】',
    `Memory block budget: ${WORKBENCH_MEMORY_MAX_BYTES} UTF-8 bytes, including references/notices. The fixed record and delegation guidance outside this block is separate.`,
    `Authority: ${STATE_SOURCE}#/charter, relative to this verified workbench; hash=${HASH.test(context?.charterHash ?? '') ? context.charterHash : 'unavailable'}; revision=${Number.isSafeInteger(context?.charterRevision) ? context.charterRevision : 'unknown'}.`,
    'A truncated field is incomplete: read its exact source field before acting on its scope or claiming its criteria are met. No omitted goal, criterion or constraint is waived. Pointer != read. History previews are optional; fetch only evidence relevant to the current assignment.',
  ].join('\n');

  const list = (key, priority, label, critical = false) => {
    const source = `${STATE_SOURCE}#/charter/${key}`;
    const values = memSource[key];
    const text = Array.isArray(values) ? values.length ? values.map((value, index) => `  - [${index}] ${typeof value === 'string' ? value : `[non-text value; read ${source}/${index}]`}`).join('\n') : '[none recorded]' : `[not loaded; read ${source}]`;
    return memoryField(key, priority, `${label}：`, text, source, Array.isArray(values) ? values.length : undefined, critical);
  };

  // Priority 1: Objective & hard constraints/restrictions
  const charterFields = [
    memoryField('objective', 1, '当前研究核心目标：', typeof memSource.objective === 'string' ? memSource.objective : `[not loaded; read ${STATE_SOURCE}#/charter/objective]`, `${STATE_SOURCE}#/charter/objective`, undefined, true),
    list('successCriteria', 1, '验收成功准则', true),
    list('constraints', 1, '任务约束', true),
    list('nonGoals', 1, '非目标与边界', true),
  ];

  // Priority 2 & 3: In-flight/non-repeatable items & disputes/overturns/invalidated evidence (lead-only, isolated from children/blind readers)
  const urgentFields = [];
  if (!child) {
    const inFlightList = [
      ...(Array.isArray(memSource.inFlightAndNonRepeatable) ? memSource.inFlightAndNonRepeatable : []),
      ...(Array.isArray(memSource.inFlightTasks) ? memSource.inFlightTasks : []),
    ].filter(v => typeof v === 'string' && v.trim());
    if (inFlightList.length) {
      urgentFields.push(memoryField(
        'inFlightAndNonRepeatable',
        2,
        '在途任务与不可重复操作：',
        inFlightList.map((item, i) => `  - [${i}] ${item}`).join('\n'),
        `${STATE_SOURCE}#/ledger (in-flight/non-repeatable)`,
        inFlightList.length,
        true,
      ));
    }

    const disputeLines = [];
    if (Array.isArray(memSource.disputesAndOverturns)) {
      for (const item of memSource.disputesAndOverturns) {
        if (typeof item === 'string' && item.trim()) disputeLines.push(`  - [争议/推翻] ${item}`);
      }
    }
    if (Array.isArray(memSource.invalidatedClaims)) {
      for (const item of memSource.invalidatedClaims) {
        if (item && typeof item === 'object') {
          const paths = Array.isArray(item.affectedPaths) && item.affectedPaths.length ? ` (受影响: ${item.affectedPaths.join(', ')})` : '';
          disputeLines.push(`  - [失效/待核:${item.status}] ${item.id}: ${item.statement}${paths}`);
        }
      }
    }
    if (Array.isArray(memSource.unresolvedBlockers)) {
      for (const item of memSource.unresolvedBlockers) {
        if (typeof item === 'string' && item.trim()) disputeLines.push(`  - [未决事项] ${item}`);
      }
    }
    if (disputeLines.length) {
      urgentFields.push(memoryField(
        'disputesAndInvalidations',
        3,
        '当前争议、失效证据与未决事项：',
        disputeLines.join('\n'),
        `${STATE_SOURCE}#/claims (disputes, refuted, invalidated)`,
        disputeLines.length,
        true,
      ));
    }
  }

  // Priority 4 & 5: Relevant valid conclusions & history index
  const historySource = `${STATE_SOURCE}#/claims (statement, evidence, acceptance.verdict) and ledger.jsonl (action, observed, lesson, signal)`;
  const count = Number.isSafeInteger(memSource.claimsCount) && memSource.claimsCount >= 0 ? memSource.claimsCount : 'unknown';
  const history = blind
    ? memoryField('history', 5, 'Blind review isolation active:', 'Author memory, historical claims, and ledger records are strictly withheld from this blind reviewer.', 'blind-review-policy')
    : child
      ? memoryField('history', 5, 'History references only for this child:', `Historical claims and ledger text are not injected. Read task-relevant fields from ${historySource}.`, historySource)
      : memoryField('history', 4, `已记录主张：${count} 条；lead history preview (at most ${HISTORY_PREVIEW_MAX_BYTES} UTF-8 bytes):`, [
        Array.isArray(memSource.acceptedClaims) && memSource.acceptedClaims.length ? `已通过内部验收主张: ${memSource.acceptedClaims.filter(value => typeof value === 'string').join('；')}` : '',
        typeof memSource.recentFindings === 'string' && memSource.recentFindings ? `最新尝试记录与观测证据 (up to 3 complete tail records):\n${memSource.recentFindings}` : '',
        `Read relevant full records from ${historySource}; a missing preview does not mean no record exists.`,
      ].filter(Boolean).join('\n'), historySource);

  const sections = [...charterFields, ...urgentFields, history];
  const overhead = Buffer.byteLength(header) + Buffer.byteLength(MEMORY_END) + sections.length + 1;
  let available = Math.max(0, WORKBENCH_MEMORY_MAX_BYTES - overhead);

  // Reserve minimum viable space for each section in strict priority order.
  const grants = sections.map(() => 0);
  for (let i = 0; i < sections.length; i++) {
    const need = Math.min(sections[i].minimum, available);
    grants[i] = need;
    available -= need;
  }

  // Distribute remaining budget by priority:
  // 1) Urgent Priority 2/3 items (in-flight/non-repeatable & disputes/overturns/invalidations) get ensured preview before history.
  const urgentStart = charterFields.length;
  const urgentEnd = urgentStart + urgentFields.length;
  if (urgentFields.length > 0 && available > 0) {
    const urgentCap = Math.min(available, Math.floor(WORKBENCH_MEMORY_MAX_BYTES * 0.30));
    let urgentPool = urgentCap;
    for (let i = urgentStart; i < urgentEnd; i++) {
      const share = Math.floor(urgentPool / (urgentEnd - i));
      const extra = Math.min(sections[i].size - grants[i], share);
      grants[i] += extra;
      urgentPool -= extra;
      available -= extra;
    }
  }

  // 2) Charter fields (Priority 1) weighted 3:4:2:1, then top up any remaining charter text.
  const weights = [3, 4, 2, 1];
  const charterShare = available;
  for (let i = 0; i < charterFields.length; i++) {
    const extra = Math.min(charterFields[i].size - grants[i], Math.floor(charterShare * weights[i] / 10));
    grants[i] += extra;
    available -= extra;
  }
  for (let i = 0; i < charterFields.length; i++) {
    const extra = Math.min(charterFields[i].size - grants[i], available);
    grants[i] += extra;
    available -= extra;
  }

  // 3) Top up any remaining urgent Priority 2/3 text if budget remains.
  for (let i = urgentStart; i < urgentEnd; i++) {
    const extra = Math.min(sections[i].size - grants[i], available);
    grants[i] += extra;
    available -= extra;
  }

  // 4) History preview (Priority 4/5) capped at HISTORY_PREVIEW_MAX_BYTES.
  const last = sections.length - 1;
  grants[last] += Math.min(Math.max(0, Math.min(history.size, HISTORY_PREVIEW_MAX_BYTES) - grants[last]), available);

  const renderedFields = sections.map((section, index) => {
    const out = section.render(grants[index]);
    return {
      key: section.key,
      priority: section.priority,
      mode: out.mode,
      utf8Bytes: out.utf8Bytes,
      source: section.source,
      critical: section.critical,
      text: out.text,
    };
  });

  const nonEmptyTexts = renderedFields.filter(f => f.text).map(f => f.text);
  let text = [header, ...nonEmptyTexts, MEMORY_END].join('\n');
  // Safety guarantee: never exceed WORKBENCH_MEMORY_MAX_BYTES even under extreme inputs.
  if (Buffer.byteLength(text, 'utf8') > WORKBENCH_MEMORY_MAX_BYTES) {
    const maxBody = WORKBENCH_MEMORY_MAX_BYTES - Buffer.byteLength(MEMORY_END) - 1;
    text = utf8Prefix(text, maxBody) + '\n' + MEMORY_END;
  }

  return {
    text,
    utf8Bytes: Buffer.byteLength(text, 'utf8'),
    budgetBytes: WORKBENCH_MEMORY_MAX_BYTES,
    criticalTruncated: renderedFields.some(f => f.critical && f.mode !== 'full'),
    fields: renderedFields.map(({ text: _t, ...meta }) => meta),
  };
}

/** Bounded excerpts are navigation aids, never replacements for a frozen charter. */
export function buildWorkbenchMemory(context, memory = context?.memory ?? {}, options = {}) {
  return buildWorkbenchMemoryDetailed(context, memory, options).text;
}

export function buildWorkbenchRecordProtocol(context, memory = context?.memory ?? {}, options = {}) {
  // Direct callers may pass context.memory. Never serialize that unbounded
  // payload again beside its budgeted rendering (the hook already separates it).
  const { memory: _memory, budget: _budget, ...recordContext } = object(context) ? context : {};
  const mem = buildWorkbenchMemory(recordContext, memory, options);
  const delegation = buildDelegationGuidance({
    selectedTools: options.selectedTools,
    restrictions: options.restrictions,
    env: options.env,
    routerDecision: options.routerDecision,
  });

  return [
    'This Pi session is joined to the confirmed res-workflow research workbench.',
    'The lead submits the initial decomposition through research_dispatch, which handles any configured confirmation for the frozen goal. Main and branch owners arrange later in-scope tasks through the native task graph and use research_communication for coordination. Return to the user for new scope, new authority or an unresolved ownership decision.',
    'Plan by scientific need and dependency, independently of available hardware slots. Defaults in a managed workbench are four concurrent Multi sessions from the main and three child slots per Multi. Submit excess items to the durable queue for automatic refill. Beyond 64 items retain the full worklist and continue with dependency-safe plans and distinct stable planIds after the prior plan settles.',
    'The host schedules and monitors workers. Routine progress stays in host records; task/plan completion and actionable exceptions notify the lead. While waiting, end the turn or do independent authorized research instead of polling statuses/resources or reading harness implementation. On delivery, verify the referenced evidence and scientific coverage; completion alone is not acceptance. Escalate a platform fault with its concise error rather than turning the research session into harness maintenance.',
    `Verified current record context: ${JSON.stringify(recordContext)}`,
    mem,
    '',
    delegation,
    '',
    '【工作流五大阶段自动识别与推进】',
    '阶段推进准则：',
    '- 1-idea (探索与构思)：文献调研、方案发散、科研问题收窄；',
    '- 2-experiment (实验与验证)：可判定实验设计、数值模拟、DFT/AIMD 运行与原始数据产出；',
    '- 3-review (评审与自检)：跨模型族交叉对抗评审、假收敛排查、反例寻找；',
    '- 4-summary (主张与闭环)：主张与实验证据逐条核对、边界确认；',
    '- 5-writing (撰写与定稿)：论文撰写、引用真实性审计、产物打包。',
    '当您检测到对话与任务已进入对应阶段时，请及时调用 research_loop action="stage" 推进阶段状态。',
    '',
    'Keep the workbench synchronized through the existing research_loop tool while doing the user-authorized research. This section does not authorize starting or restarting research, replacing the charter, installing software, or publishing.',
    'Before completing a turn that actually finishes a meaningful research attempt, call research_loop action="log" with a stable attemptId, expectedCharterHash equal to this context charterHash, the actionText, kind, expected, observed, lesson, signal and project-relative evidence paths. Reuse the same attemptId only to retry the same already-completed attempt. Do not count every tool call, file read, status query or model response as a scientific attempt.',
    'Record an actual stage change with action="stage". Do not select a stage merely because the dashboard has a template for it. Use action="narrow" only for an explicit evidence-backed narrowing decision.',
    'When the evidence supports stating or revising a research claim, call action="claim" with a stable id, statement, evidence, limitations and the actual supported/partially_supported/refuted/undetermined/failed status. Check existing records first. Do not re-upsert an unchanged accepted claim or generate claims from a task-completed signal.',
    'For reopened work use the new assignment.reportAttempt from research_dispatch status on every dispatch or communication report and on every kind=request to your parent, with a new communication requestId. Never relabel results from an older attempt.',
    'After a real review, record review-round with its observed reviewer model and response, then review-gate with the host-verified author binding. For each claim acceptance use claim-gate with the actual cross-family jury, completed counterexample evidence and unresolved obligations. Missing evidence means undetermined or blocked, never accepted. A tool success or native subagent completed status is not scientific acceptance.',
    'Only explicit user authorization permits action="publish". Internal acceptance does not authorize publication.',
    'Routine research_loop runs do not require a research budget. Observe actual usage from saved model responses; missing failures and retries remain unknown. Start a run only when the user has authorized that work.',
    'Use action="status" to inspect existing records when needed. Preserve existing research and return to the current task; do not restart a workflow to make an empty panel look populated.',
  ].join('\n');
}

/** New sessions load the hook once; each turn revalidates live membership and metadata. */
export function registerWorkbenchContext(pi, options = {}) {
  const restrictionBySession = new Map();
  const storeOpts = {
    env: options.env,
    restrictionsStoreDir: options.restrictionsStoreDir
      ?? (options.privateDir ? path.join(path.dirname(options.privateDir), 'research-session-restrictions') : undefined),
  };

  function restrictionsFor(event, ctx, input = false, context = null) {
    const sessionId = ctx?.sessionManager?.getSessionId?.();
    if (typeof sessionId !== 'string' || !sessionId) return undefined;
    const scope = ctx?.cwd ? { cwd: ctx.cwd, charterHash: context?.charterHash, sessionId } : null;
    let previous = restrictionBySession.get(sessionId);
    if (!previous && scope) {
      const persisted = readPersistedSessionRestrictions(scope, storeOpts);
      if (persisted.status === 'active' || persisted.status === 'fault') {
        previous = persisted.restrictions;
      }
    }
    const rawText = input ? event?.text : event?.prompt;
    // A one-time grant ("仅这一次允许...") never clears the persisted standing restriction!
    if (input && event?.source === 'interactive' && isOneTimePermissionGrant(rawText)) {
      const targetFlag = detectOneTimeGrantFlag(rawText);
      if (scope && previous && targetFlag && previous[targetFlag] === true) {
        issueOneTimeGrant(scope, { allowFlag: targetFlag, reason: rawText.slice(0, 160) }, storeOpts);
      }
      restrictionBySession.set(sessionId, previous ?? { noDelegate: false, readOnly: false, exportLimited: false, blocked: false });
      return restrictionBySession.get(sessionId);
    }
    const restrictions = mergeDelegationEventRestrictions(previous, event, input, ctx);
    if (!restrictionBySession.has(sessionId) && restrictionBySession.size >= 64) {
      restrictionBySession.delete(restrictionBySession.keys().next().value);
    }
    restrictionBySession.set(sessionId, restrictions);
    if (scope && (restrictions.noDelegate || restrictions.readOnly || restrictions.exportLimited || previous)) {
      try { writePersistedSessionRestrictions(scope, restrictions, storeOpts); } catch { /* host store errors fail closed on read */ }
    }
    return restrictions;
  }

  pi.on('input', (event, ctx) => {
    const context = readWorkbenchRecordContext(ctx, options);
    if (context) restrictionsFor(event, ctx, true, context);
  });
  pi.on('before_agent_start', (event, ctx) => {
    const opts = event?.systemPromptOptions;
    if (!object(opts)) return undefined;
    if (object(opts.sections)) delete opts.sections[WORKBENCH_CONTEXT_SECTION];
    if (opts.cwd !== undefined && opts.cwd !== ctx?.cwd) return undefined;
    try {
      const inspection = inspectWorkbenchRecordContext(ctx, options);
      const context = inspection.context;
      if (!context) {
        if (['charter-stale', 'assignment-stale'].includes(inspection.status)) {
          if (!object(opts.sections)) opts.sections = {};
          const bindingAction = options.contextOptions?.env?.PI_RESEARCH_HOST_DIR || process.env.PI_RESEARCH_HOST_DIR
            ? 'Use the operator-controlled pi-research host target bind command'
            : 'Use the dashboard target-binding action';
          opts.sections[WORKBENCH_CONTEXT_SECTION] = `Research workbench membership is present, but execution is blocked: ${inspection.error}. Main-session selection does not change target binding or child assignments. Preserve all workflow/scientific records; do not recreate the workflow or edit hashes. ${inspection.status === 'charter-stale' ? bindingAction + ' to explicitly continue this existing workflow at the current charter; then re-read research_dispatch status.' : 'This child belongs to an older assignment. Do not resume its research or convert it into a lead; a fresh assignment under the current target is required.'}`;
        }
        return undefined;
      }
      const { memory, ...restContext } = context;
      if (!object(opts.sections)) opts.sections = {};
      opts.sections[WORKBENCH_CONTEXT_SECTION] = buildWorkbenchRecordProtocol(restContext, memory, {
        selectedTools: opts.selectedTools,
        restrictions: restrictionsFor(event, ctx, false, context),
        env: options.env,
        routerDecision: getActiveRouterDecision(context.sessionId),
      });
    } catch { /* Missing, revoked, changed or partially written records do not abort Pi. */ }
    return undefined;
  });
}
