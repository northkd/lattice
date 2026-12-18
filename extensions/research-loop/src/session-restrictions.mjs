/**
 * Task- and session-scoped durable user restriction store (read-only,
 * no-delegate, export-limited).
 *
 * Persists restrictions in host-private storage outside the project workspace,
 * bound strictly to (cwd, charterHash, sessionId, taskScope). Supports explicit
 * expiry, explicit interactive revocation, and single-use grants that never
 * auto-promote into standing permissions.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { researchHostPaths } from './research-host-paths.mjs';

export const SESSION_RESTRICTIONS_SCHEMA = 'pi-research-session-restrictions.v1';
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_BYTES = 32 * 1024;
const SHA256_RE = /^sha256:[a-f0-9]{64}$/;
const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function sha256Hex(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

export function resolveRestrictionsDir(options = {}) {
  if (typeof options.restrictionsStoreDir === 'string' && path.isAbsolute(options.restrictionsStoreDir)) {
    return path.resolve(options.restrictionsStoreDir);
  }
  return researchHostPaths({ env: options.env ?? process.env, home: options.home }).sessionRestrictionsDir;
}

function assertNoSymlinks(targetPath, fsImpl = fs) {
  const resolved = path.resolve(targetPath);
  let cursor = path.parse(resolved).root;
  for (const part of resolved.slice(cursor.length).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part);
    try {
      const stat = fsImpl.lstatSync(cursor);
      if (stat.isSymbolicLink()) throw new Error('restriction-store-symlink');
    } catch (err) {
      if (err.code === 'ENOENT') return;
      throw err;
    }
  }
}

function scopeKey(scope) {
  const cwd = typeof scope?.cwd === 'string' && path.isAbsolute(scope.cwd) ? path.resolve(scope.cwd) : '';
  const charterHash = typeof scope?.charterHash === 'string' && SHA256_RE.test(scope.charterHash) ? scope.charterHash : '';
  const sessionId = typeof scope?.sessionId === 'string' && SAFE_ID_RE.test(scope.sessionId) ? scope.sessionId : '';
  const taskScope = typeof scope?.taskScope === 'string' && scope.taskScope.trim() ? scope.taskScope.trim().slice(0, 128) : 'default';
  if (!cwd || !charterHash || !sessionId) return null;
  return {
    cwd,
    charterHash,
    sessionId,
    taskScope,
    filename: sha256Hex(JSON.stringify([cwd, charterHash, sessionId, taskScope])) + '.json',
  };
}

function normalizeRestrictionFlags(raw) {
  const noDelegate = raw?.noDelegate === true;
  const readOnly = raw?.readOnly === true;
  const exportLimited = raw?.exportLimited === true;
  return { noDelegate, readOnly, exportLimited, blocked: noDelegate || exportLimited };
}

/**
 * Detect whether an interactive permission relaxation is explicitly single-use
 * ("仅这一次允许..." / "only once" / "for this one time").
 */
export function isOneTimePermissionGrant(text) {
  if (typeof text !== 'string') return false;
  return /(?:仅这一次|只这一次|仅本次|只此一次|临时一次|一次性(?:允许|放行|授权))|\b(?:only\s+once|just\s+this\s+once|one[- ]?time\s+(?:only|grant|exception)|single[- ]?use)\b/i.test(text);
}

export function detectOneTimeGrantFlag(text) {
  if (!isOneTimePermissionGrant(text)) return null;
  if (/(?:修改|编辑|写入|写文件|改动)|\b(?:modify|edit|write|change|read[- ]?write)\b/i.test(text)) return 'readOnly';
  if (/(?:子代理|子智能体|subagent|多智能体|委派|派发|转派)|\b(?:delegat|dispatch|sub-?agent)\b/i.test(text)) return 'noDelegate';
  if (/(?:外发|外传|上传|导出|外部模型)|\b(?:export|upload|external|third[- ]party)\b/i.test(text)) return 'exportLimited';
  return null;
}

export function readPersistedSessionRestrictions(scope, options = {}) {
  const fsImpl = options.fs ?? fs;
  const key = scopeKey(scope);
  if (!key) return { status: 'invalid-scope', restrictions: null };
  const dir = resolveRestrictionsDir(options);
  const file = path.join(dir, key.filename);

  try {
    assertNoSymlinks(file, fsImpl);
  } catch (err) {
    // Fail closed if store path is tampered with a symlink!
    return {
      status: 'fault',
      error: err.message,
      restrictions: normalizeRestrictionFlags({ noDelegate: true, readOnly: true, exportLimited: true }),
    };
  }

  let fd;
  try {
    const before = fsImpl.lstatSync(file);
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > MAX_BYTES) {
      return {
        status: 'fault',
        error: 'restriction-store-unsafe',
        restrictions: normalizeRestrictionFlags({ noDelegate: true, readOnly: true, exportLimited: true }),
      };
    }
    fd = fsImpl.openSync(file, fsImpl.constants.O_RDONLY | (fsImpl.constants.O_NOFOLLOW ?? 0) | (fsImpl.constants.O_NONBLOCK ?? 0));
    const buf = Buffer.alloc(before.size);
    let read = 0;
    while (read < before.size) {
      const n = fsImpl.readSync(fd, buf, read, before.size - read, read);
      if (!n) break;
      read += n;
    }
    const record = JSON.parse(buf.subarray(0, read).toString('utf8'));
    if (
      !record || record.schema !== SESSION_RESTRICTIONS_SCHEMA
      || record.cwd !== key.cwd
      || record.charterHash !== key.charterHash
      || record.sessionId !== key.sessionId
      || record.taskScope !== key.taskScope
    ) {
      return {
        status: 'fault',
        error: 'restriction-store-scope-mismatch',
        restrictions: normalizeRestrictionFlags({ noDelegate: true, readOnly: true, exportLimited: true }),
      };
    }

    const nowMs = options.now ? Number(options.now()) : Date.now();
    if (record.expiresAt && Number.isFinite(Date.parse(record.expiresAt)) && Date.parse(record.expiresAt) <= nowMs) {
      return { status: 'expired', record, restrictions: normalizeRestrictionFlags({}) };
    }
    return {
      status: 'active',
      record,
      restrictions: normalizeRestrictionFlags(record.restrictions),
      oneTimeGrant: record.oneTimeGrant ?? null,
    };
  } catch (err) {
    if (err.code === 'ENOENT') return { status: 'none', restrictions: null };
    return {
      status: 'fault',
      error: err.code ?? err.message,
      restrictions: normalizeRestrictionFlags({ noDelegate: true, readOnly: true, exportLimited: true }),
    };
  } finally {
    if (fd !== undefined) {
      try { fsImpl.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export function writePersistedSessionRestrictions(scope, restrictions, options = {}) {
  const fsImpl = options.fs ?? fs;
  const key = scopeKey(scope);
  if (!key) return null;
  const dir = resolveRestrictionsDir(options);
  assertNoSymlinks(dir, fsImpl);
  fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fsImpl.chmodSync(dir, 0o700); } catch { /* ignore */ }

  const file = path.join(dir, key.filename);
  const nowMs = options.now ? Number(options.now()) : Date.now();
  const ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs > 0 ? options.ttlMs : DEFAULT_TTL_MS;
  const expiresAt = typeof options.expiresAt === 'string' && Number.isFinite(Date.parse(options.expiresAt))
    ? new Date(options.expiresAt).toISOString()
    : new Date(nowMs + ttlMs).toISOString();

  const existing = readPersistedSessionRestrictions(scope, options);
  if (existing.status === 'fault') {
    throw new Error(`restriction-store-fault-refusing-overwrite:${existing.error ?? 'corrupt'}`);
  }
  const normalized = normalizeRestrictionFlags(restrictions);

  const record = {
    schema: SESSION_RESTRICTIONS_SCHEMA,
    cwd: key.cwd,
    charterHash: key.charterHash,
    sessionId: key.sessionId,
    taskScope: key.taskScope,
    restrictions: normalized,
    source: typeof options.source === 'string' ? options.source : 'user_session',
    oneTimeGrant: options.oneTimeGrant !== undefined ? options.oneTimeGrant : (existing.oneTimeGrant ?? null),
    revocations: Array.isArray(options.revocations) ? options.revocations : (existing.record?.revocations ?? []),
    createdAt: existing.record?.createdAt ?? new Date(nowMs).toISOString(),
    updatedAt: new Date(nowMs).toISOString(),
    expiresAt,
  };

  const tmp = path.join(dir, '.' + key.filename + '.' + randomUUID() + '.tmp');
  const fd = fsImpl.openSync(tmp, 'wx', 0o600);
  try {
    fsImpl.writeFileSync(fd, JSON.stringify(record, null, 2) + '\n');
    fsImpl.fsyncSync(fd);
  } finally {
    fsImpl.closeSync(fd);
  }
  try { fsImpl.renameSync(tmp, file); }
  catch (err) { try { fsImpl.rmSync(tmp, { force: true }); } catch { /* ignore */ } throw err; }
  const dirFd = fsImpl.openSync(dir, 'r');
  try { fsImpl.fsyncSync(dirFd); } finally { fsImpl.closeSync(dirFd); }
  return record;
}

/**
 * Record a single-use relaxation without clearing the underlying standing
 * restriction. Consuming the single-use token restores the standing restriction
 * so a one-time grant never turns into a permanent authorization.
 */
export function issueOneTimeGrant(scope, { allowFlag, reason = 'one_time_user_grant' }, options = {}) {
  const existing = readPersistedSessionRestrictions(scope, options);
  const standing = existing.restrictions ?? normalizeRestrictionFlags({});
  const nowMs = options.now ? Number(options.now()) : Date.now();
  const grant = {
    id: 'otg-' + randomUUID(),
    allowFlag,
    remainingUses: 1,
    reason,
    issuedAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + (options.grantTtlMs ?? 15 * 60 * 1000)).toISOString(),
  };
  writePersistedSessionRestrictions(scope, standing, { ...options, oneTimeGrant: grant, source: 'one_time_grant' });
  return grant;
}

export function consumeOneTimeGrant(scope, flagName, options = {}) {
  const loaded = readPersistedSessionRestrictions(scope, options);
  if (loaded.status !== 'active' || !loaded.oneTimeGrant) return { granted: false, standing: loaded.restrictions };
  const grant = loaded.oneTimeGrant;
  const nowMs = options.now ? Number(options.now()) : Date.now();
  if (grant.allowFlag !== flagName || grant.remainingUses < 1 || Date.parse(grant.expiresAt) <= nowMs) {
    return { granted: false, standing: loaded.restrictions };
  }
  const consumed = {
    ...grant,
    remainingUses: 0,
    consumedAt: new Date(nowMs).toISOString(),
    consumedByRequestKey: typeof options.requestKey === 'string' && options.requestKey.trim() ? options.requestKey.trim() : null,
    hostUsed: false,
  };
  writePersistedSessionRestrictions(scope, loaded.restrictions, { ...options, oneTimeGrant: consumed, source: 'one_time_grant_consumed' });
  return { granted: true, grant: consumed, standing: loaded.restrictions };
}
