import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { atomicJson, maybeJson, privateDir } from '../session-host/files.mjs';
import { ResearchSessionError } from './research-session-service.mjs';

const COUNT_KEY = { conclusion: 'conclusion', finding: 'finding', 'dead-end': 'deadEnd', artifact: 'artifact', 'open-question': 'openQuestion' };
const REPORT_CATEGORY = { completed: 'finding', failed: 'dead-end', blocked: 'open-question' };
export const BLACKBOARD_ORIGIN_KINDS = Object.freeze(['user_correction', 'review_feedback', 'model_inference', 'report', 'decision', 'explicit']);
const META_FILE = '_meta.json';
const META_SCHEMA = 'pi-research-blackboard-meta.v1';
const hash = value => createHash('sha256').update(value).digest('hex');
const text = (value, max) => typeof value === 'string' && value.trim() && value.length <= max && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value);

function defaultOriginKind(source, role) {
  if (source === 'report') return 'report';
  if (source === 'decision') return 'decision';
  if (typeof role === 'string' && /(?:critic|review|audit)/i.test(role)) return 'review_feedback';
  return 'model_inference';
}

function normalizeOriginScope(raw, scope, author) {
  const out = {};
  if (scope?.cwd) out.cwd = scope.cwd;
  if (scope?.charterHash) out.charterHash = scope.charterHash;
  if (author?.planId) out.planId = author.planId;
  if (author?.taskId) out.taskId = author.taskId;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const key of ['planId', 'taskId', 'claimId', 'stage', 'scopeNote']) {
      if (typeof raw[key] === 'string' && raw[key].trim() && raw[key].length <= 256) out[key] = raw[key].trim();
    }
  }
  return out;
}

export function findingFromReport(plan, task) {
  const at = task.reportedAt ?? task.finishedAt ?? plan.updatedAt ?? plan.createdAt;
  if (!Object.hasOwn(REPORT_CATEGORY, task.status) || typeof task.summary !== 'string' || !task.summary.trim() || !task.sessionId || !at) return null;
  return { id: `report:${plan.id}:${task.id}`, category: REPORT_CATEGORY[task.status], title: `Report from ${task.role}`,
    summary: task.summary, evidence: task.evidence ?? [], tags: [], authorSessionId: task.sessionId, authorRole: task.role,
    ...(task.evidenceManifestDigest ? { evidenceManifestDigest: task.evidenceManifestDigest } : {}),
    ...(task.evidenceCheckedAt ? { evidenceCheckedAt: task.evidenceCheckedAt } : {}),
    ...(Array.isArray(task.missingEvidence) && task.missingEvidence.length ? { missingEvidence: [...task.missingEvidence] } : {}),
    planId: plan.id, taskId: task.id, source: 'report', createdAt: at, updatedAt: at };
}

export function findingFromMessage(row) {
  // The dispatcher owns assigned reports, including receipts forwarded by communication.
  const report = row.kind === 'result' && Object.hasOwn(REPORT_CATEGORY, row.status);
  if (typeof row.summary !== 'string' || !row.summary.trim() || !row.createdAt || (report && row.assignmentReported)
      || (!report && row.kind !== 'decision' && row.intent !== 'conclusion')) return null;
  const role = row.sourceRole ?? 'collaborator';
  return { id: row.broadcastId ?? row.id, category: report ? REPORT_CATEGORY[row.status] : 'conclusion',
    title: `${report ? 'Report' : row.kind === 'decision' ? 'Decision' : 'Conclusion'} from ${role}`,
    summary: row.summary, evidence: row.evidence ?? [], tags: [], authorSessionId: row.from, authorRole: role,
    ...(row.sourcePlanId ? { planId: row.sourcePlanId } : {}), ...(row.sourceTaskId ? { taskId: row.sourceTaskId } : {}),
    source: report ? 'report' : row.kind === 'decision' ? 'decision' : 'communication', createdAt: row.createdAt, updatedAt: row.createdAt };
}

export function createResearchBlackboardService({ directory, historical = () => [], now = () => new Date() }) {
  const scopes = new Map();
  const versions = new Map();
  const scopePath = ({ cwd, ownerKey, adoptionId, charterHash }) => path.join(directory, hash(JSON.stringify([cwd, ownerKey, adoptionId, charterHash])));
  const filename = id => hash(id) + '.json';
  function readScopeMeta(root) {
    const file = path.join(root, META_FILE);
    const meta = maybeJson(file, 16 * 1024);
    if (!meta) return { version: 0, updatedAt: null };
    if (meta.schema !== META_SCHEMA || !Number.isSafeInteger(meta.version) || meta.version < 0) {
      throw new ResearchSessionError(503, 'research-blackboard-meta-corrupt');
    }
    return { version: meta.version, updatedAt: meta.updatedAt ?? null };
  }
  function bumpVersion(root, at) {
    const current = versions.has(root) ? versions.get(root) : readScopeMeta(root).version;
    const next = current + 1;
    atomicJson(path.join(root, META_FILE), { schema: META_SCHEMA, version: next, updatedAt: at });
    versions.set(root, next);
    return next;
  }
  function entriesFor(root, { forceReload = false } = {}) {
    if (forceReload || !scopes.has(root)) {
      const entries = new Map();
      const dir = privateDir(root);
      const meta = readScopeMeta(dir);
      let maxEntryVer = meta.version;
      for (const name of fs.readdirSync(dir)) {
        if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
        const entry = maybeJson(path.join(dir, name), 128 * 1024);
        if (entry && typeof entry.id === 'string' && filename(entry.id) === name && Object.hasOwn(COUNT_KEY, entry.category)) {
          entries.set(entry.id, entry);
          if (Number.isSafeInteger(entry.boardVersion) && entry.boardVersion > maxEntryVer) maxEntryVer = entry.boardVersion;
        }
      }
      scopes.set(root, entries);
      versions.set(root, maxEntryVer);
    }
    return scopes.get(root);
  }
  function versionHashFor(version, rows) {
    return 'sha256:' + hash(JSON.stringify({
      version,
      rows: rows.map(r => [r.id, r.updatedAt, r.status ?? 'active', r.boardVersion ?? 0, r.originKind ?? null]),
    }));
  }
  function save(root, entries, entry, boardVersion = undefined) {
    const record = boardVersion !== undefined ? { ...entry, boardVersion } : entry;
    atomicJson(path.join(root, filename(record.id)), record);
    entries.set(record.id, record);
    return structuredClone(record);
  }
  function findHistorical(scope, targetId) {
    let best = null;
    for (const candidate of historical(scope)) {
      if (candidate?.id !== targetId) continue;
      if (!best || candidate.updatedAt > best.updatedAt) best = candidate;
    }
    return best;
  }
  function preserveLifecycle(incoming, previous) {
    if (!previous) return incoming;
    const next = { ...incoming };
    if (previous.status === 'superseded') next.status = 'superseded';
    else if (previous.status === 'disputed' && next.status !== 'superseded') next.status = 'disputed';
    else if (previous.status && !next.status) next.status = previous.status;
    if (Array.isArray(previous.disputedBy) && previous.disputedBy.length) {
      next.disputedBy = [...new Set([...previous.disputedBy, ...(Array.isArray(next.disputedBy) ? next.disputedBy : [])])];
    }
    if (previous.disputedAt && !next.disputedAt) next.disputedAt = previous.disputedAt;
    if (previous.supersededBy && !next.supersededBy) next.supersededBy = previous.supersededBy;
    if (previous.supersededAt && !next.supersededAt) next.supersededAt = previous.supersededAt;
    return next;
  }
  return {
    publish(scope, author, input) {
      const { requestId, category, title, summary, evidence = [], tags = [], disputes, supersedes, evidenceManifestDigest, evidenceCheckedAt, missingEvidence = [], originKind, originScope } = input;
      if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(requestId) || typeof category !== 'string' || !Object.hasOwn(COUNT_KEY, category)
          || !text(title, 160) || !text(summary, 16000) || !Array.isArray(tags) || tags.length > 12 || !tags.every(tag => text(tag, 64))
          || !Array.isArray(evidence) || evidence.length > 16 || !evidence.every(file => text(file, 1024)
            && !path.isAbsolute(file) && !path.win32.isAbsolute(file) && !file.split(/[\\/]/).includes('..'))
          || !Array.isArray(missingEvidence) || missingEvidence.length > 16 || !missingEvidence.every(file => text(file, 1024)
            && !path.isAbsolute(file) && !path.win32.isAbsolute(file) && !file.split(/[\\/]/).includes('..'))
          || (evidenceManifestDigest !== undefined && (typeof evidenceManifestDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(evidenceManifestDigest)))
          || (evidenceCheckedAt !== undefined && (typeof evidenceCheckedAt !== 'string' || !Number.isFinite(Date.parse(evidenceCheckedAt))))
          || (originKind !== undefined && !BLACKBOARD_ORIGIN_KINDS.includes(originKind))
          || (disputes !== undefined && !text(disputes, 256))
          || (supersedes !== undefined && !text(supersedes, 256))
          || (disputes !== undefined && supersedes !== undefined)) {
        throw new ResearchSessionError(400, 'research-blackboard-finding-invalid');
      }
      const root = scopePath(scope), entries = entriesFor(root), id = 'finding-' + hash(JSON.stringify([author.sessionId, requestId]));
      const disputesId = disputes?.trim(), supersedesId = supersedes?.trim();
      if (disputesId === id || supersedesId === id) {
        throw new ResearchSessionError(400, 'research-blackboard-finding-invalid');
      }
      const targetId = disputesId ?? supersedesId;
      const target = targetId ? (entries.get(targetId) ?? findHistorical(scope, targetId)) : null;
      if (targetId && !target) {
        throw new ResearchSessionError(404, 'research-blackboard-target-not-found');
      }
      const at = now().toISOString(), previous = entries.get(id);
      const resolvedOriginKind = originKind ?? defaultOriginKind('explicit', author.role);
      const resolvedOriginScope = normalizeOriginScope(originScope, scope, author);
      const entry = preserveLifecycle({
        id, requestId, category, title, summary, evidence: [...evidence], tags: [...tags], authorSessionId: author.sessionId,
        authorRole: author.role, ...(author.planId ? { planId: author.planId } : {}), ...(author.taskId ? { taskId: author.taskId } : {}),
        ...(evidenceManifestDigest ? { evidenceManifestDigest } : {}),
        ...(evidenceCheckedAt ? { evidenceCheckedAt } : {}),
        ...(missingEvidence.length ? { missingEvidence: [...missingEvidence] } : {}),
        ...(disputesId ? { disputes: disputesId } : {}), ...(supersedesId ? { supersedes: supersedesId } : {}),
        originKind: resolvedOriginKind,
        originScope: resolvedOriginScope,
        source: 'explicit', createdAt: previous?.createdAt ?? at, updatedAt: at,
      }, previous);
      const targetAlreadyLinked = !target || (disputesId
        ? Array.isArray(target.disputedBy) && target.disputedBy.includes(id) && (target.status === 'disputed' || target.status === 'superseded')
        : target.status === 'superseded' && target.supersededBy === id);
      const stripVolatile = (rec) => {
        if (!rec) return null;
        const { updatedAt: _u, boardVersion: _bv, ...rest } = rec;
        return rest;
      };
      if (previous && targetAlreadyLinked && JSON.stringify(stripVolatile(previous)) === JSON.stringify(stripVolatile(entry))) {
        return structuredClone(previous);
      }
      const nextVersion = bumpVersion(root, at);
      const saved = save(root, entries, entry, nextVersion);
      if (target) {
        if (disputesId) {
          const disputedBy = [...new Set([...(Array.isArray(target.disputedBy) ? target.disputedBy : []), id])];
          save(root, entries, {
            ...target,
            status: target.status === 'superseded' ? 'superseded' : 'disputed',
            disputedBy,
            disputedAt: target.disputedAt ?? at,
          }, nextVersion);
        } else if (supersedesId) {
          save(root, entries, {
            ...target,
            status: 'superseded',
            supersededBy: id,
            supersededAt: at,
          }, nextVersion);
        }
      }
      return saved;
    },
    harvest(scope, entry) {
      if (!entry) return;
      const root = scopePath(scope), entries = entriesFor(root), previous = entries.get(entry.id);
      if (previous && previous.updatedAt >= entry.updatedAt) return;
      const nextVersion = bumpVersion(root, entry.updatedAt ?? now().toISOString());
      const enriched = {
        ...entry,
        originKind: entry.originKind ?? defaultOriginKind(entry.source, entry.authorRole),
        originScope: entry.originScope ?? normalizeOriginScope(null, scope, { planId: entry.planId, taskId: entry.taskId }),
        createdAt: previous?.createdAt ?? entry.createdAt,
      };
      save(root, entries, preserveLifecycle(enriched, previous), nextVersion);
    },
    snapshot(scope, limit = 20, maxBytes = Infinity, categories, options = {}) {
      const root = scope ? scopePath(scope) : null;
      const merged = new Map(root ? entriesFor(root, { forceReload: options?.forceReload === true }) : []);
      if (scope) for (const entry of historical(scope)) {
        const previous = merged.get(entry.id);
        if (!previous) merged.set(entry.id, entry);
        else if (entry.updatedAt > previous.updatedAt) merged.set(entry.id, preserveLifecycle(entry, previous));
      }
      const rows = [...merged.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
      const counts = { total: rows.length, conclusion: 0, finding: 0, deadEnd: 0, artifact: 0, openQuestion: 0 };
      for (const entry of rows) counts[COUNT_KEY[entry.category]]++;
      const version = root ? (versions.get(root) ?? 0) : 0;
      const versionHash = versionHashFor(version, rows);
      const snapshot = { entries: [], counts, version, versionHash, updatedAt: rows[0]?.updatedAt ?? null };
      let filtered = categories ? rows.filter(entry => categories.includes(entry.category)) : rows;
      if (options?.excludeSuperseded === true) filtered = filtered.filter(entry => entry.status !== 'superseded');
      const selected = filtered.slice(0, limit);
      if (maxBytes === Infinity) return { ...snapshot, entries: structuredClone(selected) };
      for (const entry of selected) {
        snapshot.entries.push(structuredClone(entry));
        if (Buffer.byteLength(JSON.stringify(snapshot)) <= maxBytes) continue;
        snapshot.entries.pop();
        // Some old reports fit the dispatch ledger but exceed the tool's response budget.
        if (!snapshot.entries.length) snapshot.entries.push({ ...structuredClone(entry), evidence: [] });
        break;
      }
      return snapshot;
    },
    /**
     * Event-driven change check (never polls or wakes). Explicitly separates
     * empty blackboard, unchanged version, version delta, and read failure.
     */
    checkChanges(scope, sinceVersion = 0, options = {}) {
      if (!scope) {
        return {
          status: 'read_failed',
          error: 'research-blackboard-scope-missing',
          version: null,
          versionHash: null,
          changed: false,
          empty: null,
          hint: 'Blackboard scope missing; do not assume no entries exist.',
        };
      }
      try {
        const root = scopePath(scope);
        const stored = entriesFor(root, { forceReload: options.forceReload !== false });
        const merged = new Map(stored);
        for (const entry of historical(scope)) {
          const previous = merged.get(entry.id);
          if (!previous) merged.set(entry.id, entry);
          else if (entry.updatedAt > previous.updatedAt) merged.set(entry.id, preserveLifecycle(entry, previous));
        }
        const rows = [...merged.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
        const counts = { total: rows.length, conclusion: 0, finding: 0, deadEnd: 0, artifact: 0, openQuestion: 0 };
        for (const entry of rows) counts[COUNT_KEY[entry.category]]++;
        const version = versions.get(root) ?? 0;
        const versionHash = versionHashFor(version, rows);
        const baseline = Number.isSafeInteger(sinceVersion) && sinceVersion >= 0 ? sinceVersion : 0;
        const changedEntries = rows.filter(r => (r.boardVersion ?? 0) > baseline);
        const changed = version > baseline || (baseline === 0 && changedEntries.length > 0);
        const deltaSlice = structuredClone(changedEntries.slice(0, options.limit ?? 20));
        return {
          status: 'ok',
          empty: rows.length === 0,
          changed,
          fromVersion: baseline,
          version,
          versionHash,
          counts,
          entries: deltaSlice,
          changedEntries: deltaSlice,
          disputedEntries: structuredClone(rows.filter(r => r.status === 'disputed').slice(0, 10)),
          supersededEntries: structuredClone(rows.filter(r => r.status === 'superseded').slice(0, 10)),
        };
      } catch (err) {
        return {
          status: 'read_failed',
          error: err?.code ?? err?.message ?? 'research-blackboard-read-failed',
          version: null,
          versionHash: null,
          changed: false,
          empty: null,
          entries: [],
          changedEntries: [],
          hint: 'Blackboard read failed; do not assume no entries exist.',
        };
      }
    },
  };
}
