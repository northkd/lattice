/**
 * Fail-closed reader/adapter for host-controlled receipts, publication
 * confirmations/revocations, and permanent acceptance invalidation tombstones.
 *
 * Host receipts live outside the project workspace in researchHostPaths().receiptsDir.
 * Any symlink, unreadable/corrupted store, digest mismatch, or test-marked receipt
 * fails closed.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, createPublicKey, randomUUID, verify as cryptoVerify } from 'node:crypto';
import { canonicalJson, sha256Bytes, sha256Canonical } from './canonical-json.mjs';
import { isTestMarkedReceipt } from './model-identity.mjs';
import { researchHostPaths } from './research-host-paths.mjs';

export const REVIEW_INPUT_DELIVERY_SCHEMA = 'pi-research-host.review-input-delivery.v1';
export const REVIEW_ROUND_RECEIPT_SCHEMA = 'pi-research-host.review-round-receipt.v1';
export const REVIEW_TERMINATION_RECEIPT_SCHEMA = 'pi-research-host.review-termination-receipt.v1';
export const EXECUTION_RECEIPT_SCHEMA = 'pi-research-host.execution-receipt.v1';
export const PUBLICATION_CONFIRMATION_SCHEMA = 'pi-research-host.publication-confirmation.v1';
export const PUBLICATION_AUTHORIZATION_SCHEMA = 'pi-research-host.publication-authorization.v1';
export const PUBLICATION_REVOCATION_SCHEMA = 'pi-research-host.publication-revocation.v1';
export const ACCEPTANCE_INVALIDATION_SCHEMA = 'pi-research-host.acceptance-invalidation.v1';
export const COLD_READ_ISOLATION_SCHEMA = 'pi-research-host.cold-read-isolation.v1';
export const DISPATCH_TASK_EXECUTION_SCHEMA = 'pi-research-host.dispatch-task-execution.v1';
export const HOST_RECEIPT_PUBLIC_KEY_FILE = 'host-receipt-public.pem';

const SHA256_RE = /^sha256:[a-f0-9]{64}$/;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export class HostReceiptStoreFault extends Error {
  constructor(code, message, detail = {}) {
    super(message ?? code);
    this.name = 'HostReceiptStoreFault';
    this.code = code;
    this.fault = 'manual_reconciliation_required';
    this.detail = detail;
  }
}

function sha256Hex(value) {
  return createHash('sha256').update(Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8')).digest('hex');
}

export function resolveHostReceiptsDir(options = {}) {
  if (typeof options.hostReceiptsDir === 'string' && path.isAbsolute(options.hostReceiptsDir)) {
    return path.resolve(options.hostReceiptsDir);
  }
  return researchHostPaths({ env: options.env ?? process.env, home: options.home }).receiptsDir;
}

function assertNoSymlinks(targetPath, fsImpl = fs) {
  const resolved = path.resolve(targetPath);
  let cursor = path.parse(resolved).root;
  for (const part of resolved.slice(cursor.length).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part);
    try {
      const stat = fsImpl.lstatSync(cursor);
      if (stat.isSymbolicLink()) throw new HostReceiptStoreFault('host-store-symlink', `symlink refused: ${cursor}`);
    } catch (err) {
      if (err.code === 'ENOENT') return;
      throw err;
    }
  }
}

function ensurePrivateDirectory(dir, fsImpl = fs) {
  assertNoSymlinks(dir, fsImpl);
  fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fsImpl.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new HostReceiptStoreFault('host-store-dir-unsafe', `unsafe host directory: ${dir}`);
  }
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw new HostReceiptStoreFault('host-store-owner-mismatch', `host directory owner mismatch: ${dir}`);
  }
  try { fsImpl.chmodSync(dir, 0o700); } catch { /* best effort on synthetic fs */ }
  return dir;
}

function readStableBytes(file, maxBytes = 2 * 1024 * 1024, fsImpl = fs) {
  assertNoSymlinks(file, fsImpl);
  let fd;
  try {
    const before = fsImpl.lstatSync(file);
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > maxBytes) {
      throw new HostReceiptStoreFault('host-store-file-unsafe', `unsafe host file: ${file}`);
    }
    if (typeof process.getuid === 'function' && before.uid !== process.getuid()) {
      throw new HostReceiptStoreFault('host-store-owner-mismatch', `host file owner mismatch: ${file}`);
    }
    fd = fsImpl.openSync(file, fsImpl.constants.O_RDONLY | (fsImpl.constants.O_NOFOLLOW ?? 0) | (fsImpl.constants.O_NONBLOCK ?? 0));
    const opened = fsImpl.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.size > maxBytes) {
      throw new HostReceiptStoreFault('host-store-file-changed', `host file changed during open: ${file}`);
    }
    const buf = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < opened.size) {
      const n = fsImpl.readSync(fd, buf, offset, opened.size - offset, offset);
      if (!n) break;
      offset += n;
    }
    const after = fsImpl.fstatSync(fd);
    const named = fsImpl.lstatSync(file);
    if (offset !== opened.size || after.size !== opened.size || after.mtimeMs !== before.mtimeMs || named.ino !== opened.ino || named.dev !== opened.dev) {
      throw new HostReceiptStoreFault('host-store-file-changed', `host file changed during read: ${file}`);
    }
    return buf;
  } finally {
    if (fd !== undefined) fsImpl.closeSync(fd);
  }
}

function readVerifiedJson(file, maxBytes = 512 * 1024, fsImpl = fs) {
  let bytes;
  try {
    bytes = readStableBytes(file, maxBytes, fsImpl);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    if (err instanceof HostReceiptStoreFault) throw err;
    throw new HostReceiptStoreFault('host-store-unreadable', err.message, { file, cause: err.code ?? err.message });
  }
  let parsed;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new HostReceiptStoreFault('host-store-corrupt', `corrupt host record: ${file}`, { file });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HostReceiptStoreFault('host-store-corrupt', `invalid host record object: ${file}`, { file });
  }
  return parsed;
}

function atomicWriteJson(file, value, fsImpl = fs) {
  ensurePrivateDirectory(path.dirname(file), fsImpl);
  try {
    const prev = fsImpl.lstatSync(file);
    if (!prev.isFile() || prev.isSymbolicLink()) {
      throw new HostReceiptStoreFault('host-store-file-unsafe', `refusing to overwrite unsafe file: ${file}`);
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const tmp = path.join(path.dirname(file), '.' + path.basename(file) + '.' + randomUUID() + '.tmp');
  const serialized = JSON.stringify(value, null, 2) + '\n';
  let fd;
  try {
    fd = fsImpl.openSync(tmp, 'wx', 0o600);
    fsImpl.writeFileSync(fd, serialized);
    fsImpl.fsyncSync(fd);
  } catch (err) {
    if (fd !== undefined) { try { fsImpl.closeSync(fd); } catch { /* ignore */ } fd = undefined; }
    try { fsImpl.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw new HostReceiptStoreFault('host-store-write-failed', `failed to persist host record: ${err.message}`, { file, cause: err.code ?? err.message });
  } finally {
    if (fd !== undefined) fsImpl.closeSync(fd);
  }
  try {
    fsImpl.renameSync(tmp, file);
  } catch (err) {
    try { fsImpl.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw new HostReceiptStoreFault('host-store-commit-failed', `failed to commit host record: ${err.message}`, { file, cause: err.code ?? err.message });
  }
  try {
    const dirFd = fsImpl.openSync(path.dirname(file), 'r');
    try { fsImpl.fsyncSync(dirFd); } finally { fsImpl.closeSync(dirFd); }
  } catch (err) {
    throw new HostReceiptStoreFault('host-store-dir-sync-failed', `failed to fsync host directory: ${err.message}`, { file });
  }
}

function stripEnvelopeFields(record) {
  const {
    receiptDigest: _d,
    signatureAlg: _a,
    keyId: _k,
    signature: _s,
    ...body
  } = record;
  return body;
}

export function readHostPublicKey(root, fsImpl = fs, options = {}) {
  try {
    let publicKey;
    if (options.hostPublicKey) {
      publicKey = typeof options.hostPublicKey === 'string' || Buffer.isBuffer(options.hostPublicKey)
        ? createPublicKey(options.hostPublicKey)
        : options.hostPublicKey;
    } else {
      const pubFile = path.join(root, HOST_RECEIPT_PUBLIC_KEY_FILE);
      let bytes;
      try {
        bytes = readStableBytes(pubFile, 16 * 1024, fsImpl);
      } catch (err) {
        if (err.code === 'ENOENT') return { ok: false, reason: 'missing_host_public_key' };
        if (err instanceof HostReceiptStoreFault) return { ok: false, fault: true, reason: err.code };
        return { ok: false, fault: true, reason: err.code ?? 'host_public_key_unreadable' };
      }
      publicKey = createPublicKey(bytes.toString('utf8'));
    }
    if (publicKey.asymmetricKeyType !== 'ed25519') {
      return { ok: false, fault: true, reason: 'unsupported_host_public_key_type' };
    }
    const der = publicKey.export({ type: 'spki', format: 'der' });
    const keyId = 'ed25519:' + sha256Hex(der).slice(0, 24);
    return { ok: true, publicKey, keyId };
  } catch (err) {
    return { ok: false, fault: true, reason: err?.code ?? 'invalid_host_public_key' };
  }
}

function verifyReceiptDigest(record, expectedSchema, allowedWriters) {
  if (!record || typeof record !== 'object') return { ok: false, reason: 'missing_receipt' };
  if (isTestMarkedReceipt(record)) return { ok: false, reason: 'test_marked_receipt_rejected' };
  if (record.schema !== expectedSchema) return { ok: false, reason: `schema_mismatch:${record.schema ?? 'missing'}` };
  if (allowedWriters && !allowedWriters.includes(record.trustedWriter)) {
    return { ok: false, reason: `untrusted_writer:${record.trustedWriter ?? 'missing'}` };
  }
  if (typeof record.receiptDigest !== 'string' || !SHA256_RE.test(record.receiptDigest)) {
    return { ok: false, reason: 'missing_receipt_digest' };
  }
  const body = stripEnvelopeFields(record);
  const computed = sha256Bytes(canonicalJson(body));
  if (computed !== record.receiptDigest) return { ok: false, reason: 'receipt_digest_mismatch' };
  return { ok: true };
}

function verifyOptionalSignature(record, root, fsImpl = fs, options = {}) {
  if (record.signature === undefined && record.signatureAlg === undefined && record.keyId === undefined) {
    return { ok: true, signed: false };
  }
  if (record.signatureAlg !== 'ed25519' || typeof record.keyId !== 'string' || typeof record.signature !== 'string' || !record.signature.trim()) {
    return { ok: false, reason: 'malformed_host_signature' };
  }
  const pub = readHostPublicKey(root, fsImpl, options);
  if (!pub.ok) return { ok: false, fault: pub.fault === true, reason: pub.reason };
  if (record.keyId !== pub.keyId) return { ok: false, reason: 'host_key_id_mismatch' };
  const body = stripEnvelopeFields(record);
  const payload = Buffer.from(canonicalJson({ ...body, receiptDigest: record.receiptDigest }), 'utf8');
  let valid = false;
  try {
    valid = cryptoVerify(null, payload, pub.publicKey, Buffer.from(record.signature, 'base64'));
  } catch {
    valid = false;
  }
  if (!valid) return { ok: false, reason: 'invalid_host_signature' };
  return { ok: true, signed: true, keyId: pub.keyId };
}

function verifySignedHostReceipt(record, expectedSchema, allowedWriters, root, fsImpl = fs, options = {}) {
  const digestCheck = verifyReceiptDigest(record, expectedSchema, allowedWriters);
  if (!digestCheck.ok) return digestCheck;
  if (record.signatureAlg !== 'ed25519' || typeof record.keyId !== 'string' || typeof record.signature !== 'string' || !record.signature.trim()) {
    return { ok: false, reason: 'missing_host_signature' };
  }
  return verifyOptionalSignature(record, root, fsImpl, options);
}

function withDigest(body) {
  const rest = stripEnvelopeFields(body);
  return { ...rest, receiptDigest: sha256Bytes(canonicalJson(rest)) };
}

// v2 sorts by UTF-16 code units. Locale-dependent v1 signatures are never upgraded.
export const REVIEW_MATERIALS_SCHEMA = 'pi-research-loop.review-materials.v2';

// Shared by the snapshot writer and the independent receipt reader.
export function computeReviewMaterialsDigest(materials = []) {
  if (!Array.isArray(materials)) throw new Error('materials must be an array');
  const files = materials.map(item => {
    if (!item || typeof item !== 'object') throw new Error('invalid material entry');
    const p = typeof item.path === 'string' && item.path.trim();
    if (!p) throw new Error('material entry path is required');
    if (typeof item.sha256 !== 'string' || !SHA256_RE.test(item.sha256)) throw new Error(`material entry ${p} missing valid sha256`);
    const bytes = Number(item.bytes);
    if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error(`material entry ${p} has invalid byte length`);
    return { path: p, role: typeof item.role === 'string' && item.role.trim() ? item.role.trim() : 'artifact', sha256: item.sha256, bytes };
  // Code-unit order is deterministic even for canonically equivalent POSIX names.
  // Never rewrite old signatures: a differing legacy digest remains unverified.
  }).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.role < b.role ? -1 : a.role > b.role ? 1 : 0));
  return sha256Canonical({ schema: REVIEW_MATERIALS_SCHEMA, version: 2, files });
}

function reviewRunDir(root, cwd, charterHash, runId) {
  return path.join(root, 'reviews', sha256Hex(JSON.stringify([cwd, charterHash])), sha256Hex(runId));
}

function executionDir(root, cwd, charterHash) {
  return path.join(root, 'executions', sha256Hex(JSON.stringify([cwd, charterHash])));
}

function coldReadDir(root, cwd, charterHash) {
  return path.join(root, 'cold-reads', sha256Hex(JSON.stringify([cwd, charterHash])));
}

function dispatchTaskDir(root, cwd, charterHash) {
  return path.join(root, 'dispatch-tasks', sha256Hex(JSON.stringify([cwd, charterHash])));
}

function claimRoot(root, cwd) {
  return path.join(root, 'claims', sha256Hex(cwd));
}

export function readHostReviewRunReceipts(cwd, charterHash, runId, options = {}) {
  const fsImpl = options.fs ?? fs;
  const root = resolveHostReceiptsDir(options);
  if (!SAFE_ID_RE.test(runId ?? '') || !SHA256_RE.test(charterHash ?? '')) {
    return { available: false, reason: 'invalid_run_identity', rounds: new Map(), deliveries: new Map(), termination: null };
  }
  const dir = reviewRunDir(root, cwd, charterHash, runId);
  try {
    assertNoSymlinks(dir, fsImpl);
  } catch (err) {
    return { available: false, fault: true, reason: err.code ?? 'host_store_unsafe', rounds: new Map(), deliveries: new Map(), termination: null };
  }
  if (!fsImpl.existsSync(dir)) {
    return { available: false, reason: 'host_review_receipts_missing', rounds: new Map(), deliveries: new Map(), termination: null };
  }
  let entries;
  try {
    entries = fsImpl.readdirSync(dir);
  } catch {
    return { available: false, fault: true, reason: 'host_review_dir_unreadable', rounds: new Map(), deliveries: new Map(), termination: null };
  }

  const rounds = new Map();
  const deliveries = new Map();
  const issues = [];
  let termination = null;
  let authorBinding = null, initialAuthors = null;

  for (const name of entries) {
    const file = path.join(dir, name);
    let m;
    if ((m = /^round-(\d+)\.json$/.exec(name))) {
      const roundNum = Number(m[1]);
      try {
        const rec = readVerifiedJson(file, 512 * 1024, fsImpl);
        const check = verifySignedHostReceipt(rec, REVIEW_ROUND_RECEIPT_SCHEMA, ['research-host'], root, fsImpl, options);
        if (!check.ok) { issues.push(`round ${roundNum} host receipt invalid: ${check.reason}`); continue; }
        if (rec.cwd !== cwd || rec.charterHash !== charterHash || rec.runId !== runId || rec.round !== roundNum) {
          issues.push(`round ${roundNum} host receipt scope/round mismatch`); continue;
        }
        rounds.set(roundNum, rec);
      } catch (err) {
        issues.push(`round ${roundNum} host receipt unreadable: ${err.code ?? err.message}`);
      }
    } else if ((m = /^delivery-round-(\d+)\.json$/.exec(name))) {
      const roundNum = Number(m[1]);
      try {
        const rec = readVerifiedJson(file, 512 * 1024, fsImpl);
        const check = verifySignedHostReceipt(rec, REVIEW_INPUT_DELIVERY_SCHEMA, ['research-host'], root, fsImpl, options);
        if (!check.ok) { issues.push(`round ${roundNum} delivery receipt invalid: ${check.reason}`); continue; }
        if (rec.cwd !== cwd || rec.charterHash !== charterHash || rec.runId !== runId || rec.round !== roundNum) {
          issues.push(`round ${roundNum} delivery receipt scope/round mismatch`); continue;
        }
        deliveries.set(roundNum, rec);
      } catch (err) {
        issues.push(`round ${roundNum} delivery receipt unreadable: ${err.code ?? err.message}`);
      }
    } else if (name === 'authors.json' || name === 'input-authors.json') {
      try {
        const initial = name === 'input-authors.json';
        const rec = readVerifiedJson(file, 256 * 1024, fsImpl);
        const schema = initial ? 'pi-research-host.review-input-authors.v1' : 'pi-research-host.review-authors.v1';
        const check = verifySignedHostReceipt(rec, schema, ['research-host'], root, fsImpl, options);
        if (!check.ok || rec.cwd !== cwd || rec.charterHash !== charterHash || rec.runId !== runId
            || !Array.isArray(rec.authors) || !rec.authors.length) issues.push('invalid host author binding');
        else if (initial) initialAuthors = rec;
        else authorBinding = rec;
      } catch { issues.push('unreadable host author binding'); }
    } else if (name === 'termination.json') {
      try {
        const rec = readVerifiedJson(file, 512 * 1024, fsImpl);
        const check = verifySignedHostReceipt(rec, REVIEW_TERMINATION_RECEIPT_SCHEMA, ['research-host-run-manager'], root, fsImpl, options);
        if (!check.ok) { issues.push(`termination receipt invalid: ${check.reason}`); continue; }
        if (rec.cwd !== cwd || rec.charterHash !== charterHash || rec.runId !== runId) {
          issues.push('termination receipt scope mismatch'); continue;
        }
        termination = rec;
      } catch (err) {
        issues.push(`termination receipt unreadable: ${err.code ?? err.message}`);
      }
    }
  }
  if (authorBinding && (initialAuthors || authorBinding.initialAuthorDigest)) {
    if (!initialAuthors || initialAuthors.receiptDigest !== authorBinding.initialAuthorDigest
        || initialAuthors.materialsDigest !== authorBinding.initialMaterialsDigest
        || canonicalJson(initialAuthors.authors) !== canonicalJson(authorBinding.authors.slice(0, initialAuthors.authors.length))) {
      issues.push('missing or mismatched initial author receipt');
    }
    const outputs = authorBinding.outputBindings;
    if (!Array.isArray(outputs) || !outputs.length || new Set(outputs.map(row => row?.path)).size !== outputs.length
        || outputs.some(row => !row?.path || !SHA256_RE.test(row.executionDigest ?? '')
          || !authorBinding.authors.slice(initialAuthors?.authors.length ?? 0).some(a => a.childRunId === row.childRunId)
          || [...deliveries.values()].some(d => !Array.isArray(d.materials) || !d.materials.some(m => m.role === 'experiment'
            && m.path === row.path && m.sha256 === row.sha256 && m.bytes === row.bytes)))) {
      issues.push('missing or mismatched stage2 output bindings');
    } else {
      // Subtract exactly one copy of every witnessed output. What remains must
      // reproduce the original author manifest, including paths, roles and bytes.
      const paths = new Set(outputs.map(row => row.path));
      for (const [round, delivery] of deliveries) {
        try {
          const files = delivery.materials;
          const prior = files.filter(m => !paths.has(m.path));
          if (prior.length + paths.size !== files.length || files.some(m => !Number.isSafeInteger(m.bytes))
              || computeReviewMaterialsDigest(prior) !== initialAuthors?.materialsDigest
              || computeReviewMaterialsDigest(files) !== authorBinding.materialsDigest
              || delivery.materialsDigest !== authorBinding.materialsDigest) throw new Error('material-set-mismatch');
        } catch { issues.push(`round ${round}: delivery differs from initial materials plus witnessed outputs`); }
      }
    }
  }
  return { available: true, dir, rounds, deliveries, termination, authorBinding, issues };
}

export function readHostReviewRawArtifact(cwd, charterHash, runId, round, responseFormat, options = {}) {
  const fsImpl = options.fs ?? fs;
  const root = resolveHostReceiptsDir(options);
  const ext = responseFormat === 'text/plain;charset=utf-8' ? 'txt' : responseFormat === 'application/json;canonical=rfc8785' ? 'json' : null;
  if (!ext) return null;
  const file = path.join(reviewRunDir(root, cwd, charterHash, runId), `round-${round}.raw.${ext}`);
  try {
    const bytes = readStableBytes(file, 4 * 1024 * 1024, fsImpl);
    return { bytes, text: bytes.toString('utf8'), digest: sha256Bytes(bytes), file };
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

export function readHostExecutionReceipt(cwd, charterHash, receiptId, options = {}) {
  const fsImpl = options.fs ?? fs;
  const root = resolveHostReceiptsDir(options);
  if (!SAFE_ID_RE.test(receiptId ?? '') || !SHA256_RE.test(charterHash ?? '')) {
    return { ok: false, reason: 'invalid_receipt_id' };
  }
  const file = path.join(executionDir(root, cwd, charterHash), `${sha256Hex(receiptId)}.json`);
  let rec;
  try {
    rec = readVerifiedJson(file, 512 * 1024, fsImpl);
  } catch (err) {
    return { ok: false, fault: true, reason: err.code ?? 'host_receipt_unreadable' };
  }
  if (!rec) return { ok: false, reason: 'missing_host_execution_receipt' };
  const check = verifySignedHostReceipt(rec, EXECUTION_RECEIPT_SCHEMA, ['research-host'], root, fsImpl, options);
  if (!check.ok) return { ok: false, fault: check.fault === true, reason: check.reason };
  if (rec.cwd !== cwd || rec.charterHash !== charterHash || rec.receiptId !== receiptId) {
    return { ok: false, reason: 'execution_receipt_scope_mismatch' };
  }
  return { ok: true, receipt: rec };
}

export function readHostColdReadIsolationReceipt(cwd, charterHash, receiptId, options = {}) {
  const fsImpl = options.fs ?? fs;
  const root = resolveHostReceiptsDir(options);
  if (!SAFE_ID_RE.test(receiptId ?? '') || !SHA256_RE.test(charterHash ?? '')) {
    return { ok: false, reason: 'invalid_cold_read_receipt_id' };
  }
  const file = path.join(coldReadDir(root, cwd, charterHash), `${sha256Hex(receiptId)}.json`);
  let rec;
  try {
    rec = readVerifiedJson(file, 128 * 1024, fsImpl);
  } catch (err) {
    return { ok: false, fault: true, reason: err.code ?? 'cold_read_receipt_unreadable' };
  }
  if (!rec) return { ok: false, reason: 'missing_host_cold_read_isolation_receipt' };
  const check = verifySignedHostReceipt(rec, COLD_READ_ISOLATION_SCHEMA, ['research-host'], root, fsImpl, options);
  if (!check.ok) return { ok: false, fault: check.fault === true, reason: check.reason };
  if (rec.cwd !== cwd || rec.charterHash !== charterHash || rec.receiptId !== receiptId) {
    return { ok: false, reason: 'cold_read_receipt_scope_mismatch' };
  }
  if (
    rec.guaranteed !== true
    || rec.isolatedContext !== true
    || rec.noAuthorMemoryInjected !== true
    || rec.authorMemoryPathsBlocked !== true
    || rec.crossProjectBlocked !== true
    || rec.unauthorizedToolsBlocked !== true
    || rec.workflowDigestWithheld !== true
    || typeof rec.sessionId !== 'string'
    || !SAFE_ID_RE.test(rec.sessionId)
  ) {
    return { ok: false, reason: 'host_cannot_guarantee_cold_read_isolation' };
  }
  return { ok: true, receipt: rec };
}

export function readHostDispatchTaskExecutionReceipt(cwd, charterHash, receiptId, options = {}) {
  const fsImpl = options.fs ?? fs;
  const root = resolveHostReceiptsDir(options);
  if (!SAFE_ID_RE.test(receiptId ?? '') || !SHA256_RE.test(charterHash ?? '')) {
    return { ok: false, reason: 'invalid_dispatch_receipt_id' };
  }
  const file = path.join(dispatchTaskDir(root, cwd, charterHash), `${sha256Hex(receiptId)}.json`);
  let rec;
  try {
    rec = readVerifiedJson(file, 256 * 1024, fsImpl);
  } catch (err) {
    return { ok: false, fault: true, reason: err.code ?? 'dispatch_receipt_unreadable' };
  }
  if (!rec) return { ok: false, reason: 'missing_host_dispatch_task_receipt' };
  const check = verifySignedHostReceipt(rec, DISPATCH_TASK_EXECUTION_SCHEMA, ['research-host'], root, fsImpl, options);
  if (!check.ok) return { ok: false, fault: check.fault === true, reason: check.reason };
  if (rec.cwd !== cwd || rec.charterHash !== charterHash || rec.receiptId !== receiptId) {
    return { ok: false, reason: 'dispatch_receipt_scope_mismatch' };
  }
  return { ok: true, receipt: rec };
}

export function readHostPublicationConfirmation(cwd, receiptId, options = {}) {
  const fsImpl = options.fs ?? fs;
  const root = resolveHostReceiptsDir(options);
  if (!SAFE_ID_RE.test(receiptId ?? '')) return { ok: false, reason: 'invalid_confirmation_receipt_id' };
  const file = path.join(claimRoot(root, cwd), 'confirmations', `${sha256Hex(receiptId)}.json`);
  let rec;
  try {
    rec = readVerifiedJson(file, 128 * 1024, fsImpl);
  } catch (err) {
    return { ok: false, fault: true, reason: err.code ?? 'confirmation_store_unreadable' };
  }
  if (!rec) return { ok: false, reason: 'missing_host_confirmation_receipt' };
  const check = verifySignedHostReceipt(rec, PUBLICATION_CONFIRMATION_SCHEMA, ['research-host-operator'], root, fsImpl, options);
  if (!check.ok) return { ok: false, fault: check.fault === true, reason: check.reason };
  if (rec.cwd !== cwd || rec.receiptId !== receiptId) return { ok: false, reason: 'confirmation_scope_mismatch' };
  return { ok: true, receipt: rec };
}

export function recordHostPublicationAuthorization(cwd, authRecord, options = {}) {
  const fsImpl = options.fs ?? fs;
  const root = resolveHostReceiptsDir(options);
  const record = withDigest({
    ...authRecord,
    schema: PUBLICATION_AUTHORIZATION_SCHEMA,
    protocolVersion: '1',
    trustedWriter: 'research-host',
    cwd,
  });
  const file = path.join(claimRoot(root, cwd), 'authorizations', `${sha256Hex(record.authorizationId)}.json`);
  atomicWriteJson(file, record, fsImpl);
  return record;
}

export function readHostPublicationAuthorization(cwd, authorizationId, options = {}) {
  const fsImpl = options.fs ?? fs;
  const root = resolveHostReceiptsDir(options);
  if (!SAFE_ID_RE.test(authorizationId ?? '')) return { ok: false, reason: 'invalid_authorization_id' };
  const file = path.join(claimRoot(root, cwd), 'authorizations', `${sha256Hex(authorizationId)}.json`);
  let rec;
  try {
    rec = readVerifiedJson(file, 128 * 1024, fsImpl);
  } catch (err) {
    return { ok: false, fault: true, reason: err.code ?? 'authorization_store_unreadable' };
  }
  if (!rec) return { ok: false, reason: 'missing_host_authorization' };
  const check = verifyReceiptDigest(rec, PUBLICATION_AUTHORIZATION_SCHEMA, ['research-host']);
  if (!check.ok) return { ok: false, reason: check.reason };
  if (rec.cwd !== cwd || rec.authorizationId !== authorizationId) return { ok: false, reason: 'authorization_scope_mismatch' };
  return { ok: true, record: rec };
}

export function recordHostPublicationRevocation(cwd, input, options = {}) {
  const fsImpl = options.fs ?? fs;
  const root = resolveHostReceiptsDir(options);
  const keys = [...new Set([input.authorizationId, input.acceptanceVersion, input.confirmationReceiptId].filter(k => SAFE_ID_RE.test(k ?? '')))];
  if (!keys.length) throw new Error('revocation requires authorizationId, acceptanceVersion, or confirmationReceiptId');
  const revokedAt = (options.now ? new Date(options.now()) : new Date()).toISOString();
  const written = [];
  for (const key of keys) {
    const record = withDigest({
      schema: PUBLICATION_REVOCATION_SCHEMA,
      protocolVersion: '1',
      trustedWriter: 'research-host',
      cwd,
      key,
      authorizationId: input.authorizationId ?? null,
      acceptanceVersion: input.acceptanceVersion ?? null,
      confirmationReceiptId: input.confirmationReceiptId ?? null,
      reason: typeof input.reason === 'string' && input.reason.trim() ? input.reason.trim().slice(0, 500) : 'revoked',
      revokedAt,
    });
    const file = path.join(claimRoot(root, cwd), 'revocations', `${sha256Hex(key)}.json`);
    atomicWriteJson(file, record, fsImpl);
    written.push(record);
  }
  return written[0];
}

export function readHostPublicationRevocation(cwd, keys, options = {}) {
  const fsImpl = options.fs ?? fs;
  const root = resolveHostReceiptsDir(options);
  const dir = path.join(claimRoot(root, cwd), 'revocations');
  try {
    assertNoSymlinks(dir, fsImpl);
  } catch (err) {
    return { status: 'fault', fault: 'manual_reconciliation_required', reason: err.code ?? 'revocation_store_unsafe' };
  }
  for (const key of keys.filter(k => SAFE_ID_RE.test(k ?? ''))) {
    const file = path.join(dir, `${sha256Hex(key)}.json`);
    let rec;
    try {
      rec = readVerifiedJson(file, 128 * 1024, fsImpl);
    } catch (err) {
      return { status: 'fault', fault: 'manual_reconciliation_required', reason: err.code ?? 'revocation_store_unreadable' };
    }
    if (!rec) continue;
    const check = verifyReceiptDigest(rec, PUBLICATION_REVOCATION_SCHEMA, ['research-host']);
    const sigCheck = check.ok ? verifyOptionalSignature(rec, root, fsImpl, options) : { ok: false };
    if (!check.ok || !sigCheck.ok || rec.cwd !== cwd) {
      return { status: 'fault', fault: 'manual_reconciliation_required', reason: 'revocation_record_corrupt' };
    }
    return { status: 'revoked', record: rec };
  }
  return { status: 'active' };
}

/**
 * Inspect host-controlled invalidation tombstones, interrupted invalidation
 * intents, and crash-pending verification markers for an acceptanceVersion.
 */
export function readAcceptanceHostStatus(cwd, acceptanceVersion, options = {}) {
  const fsImpl = options.fs ?? fs;
  const root = resolveHostReceiptsDir(options);
  if (!SAFE_ID_RE.test(acceptanceVersion ?? '')) {
    return { status: 'fault', fault: 'manual_reconciliation_required', reason: 'invalid_acceptance_version' };
  }
  const base = claimRoot(root, cwd);
  const keyHash = sha256Hex(acceptanceVersion);
  const invFile = path.join(base, 'invalidations', `${keyHash}.json`);
  const intentFile = path.join(base, 'invalidation-intents', `${keyHash}.json`);
  const pendingFile = path.join(base, 'check-pending', `${keyHash}.json`);

  try {
    assertNoSymlinks(base, fsImpl);
    const inv = readVerifiedJson(invFile, 128 * 1024, fsImpl);
    if (inv) {
      const check = verifyReceiptDigest(inv, ACCEPTANCE_INVALIDATION_SCHEMA, ['research-host']);
      const sigCheck = check.ok ? verifyOptionalSignature(inv, root, fsImpl, options) : { ok: false };
      if (!check.ok || !sigCheck.ok || inv.cwd !== cwd || inv.acceptanceVersion !== acceptanceVersion || inv.permanent !== true) {
        return { status: 'fault', fault: 'manual_reconciliation_required', reason: 'invalidation_tombstone_corrupt' };
      }
      return { status: 'invalidated', permanent: true, record: inv };
    }
    const intent = readVerifiedJson(intentFile, 128 * 1024, fsImpl);
    if (intent) {
      // A previous invalidation write crashed before the final tombstone committed.
      // Never default-allow after persistence interruption.
      return {
        status: 'fault',
        fault: 'manual_reconciliation_required',
        reason: 'interrupted_invalidation_commit',
        intent,
      };
    }
    const pending = readVerifiedJson(pendingFile, 128 * 1024, fsImpl);
    if (pending) {
      return { status: 'pending_recheck', reason: 'interrupted_verification_check', pending };
    }
    return { status: 'clear' };
  } catch (err) {
    return {
      status: 'fault',
      fault: 'manual_reconciliation_required',
      reason: err.code ?? 'host_store_unreadable',
      error: err.message,
    };
  }
}

export function beginAcceptanceVerification(cwd, { claimId, acceptanceVersion }, options = {}) {
  const fsImpl = options.fs ?? fs;
  const root = resolveHostReceiptsDir(options);
  const keyHash = sha256Hex(acceptanceVersion);
  const pendingFile = path.join(claimRoot(root, cwd), 'check-pending', `${keyHash}.json`);
  const marker = {
    schema: 'pi-research-host.acceptance-check-pending.v1',
    cwd,
    claimId,
    acceptanceVersion,
    startedAt: (options.now ? new Date(options.now()) : new Date()).toISOString(),
    pid: process.pid,
  };
  atomicWriteJson(pendingFile, marker, fsImpl);
  return pendingFile;
}

export function endAcceptanceVerification(cwd, acceptanceVersion, options = {}) {
  const fsImpl = options.fs ?? fs;
  const root = resolveHostReceiptsDir(options);
  const keyHash = sha256Hex(acceptanceVersion);
  const pendingFile = path.join(claimRoot(root, cwd), 'check-pending', `${keyHash}.json`);
  try {
    fsImpl.unlinkSync(pendingFile);
  } catch (err) {
    if (err.code !== 'ENOENT') {
      throw new HostReceiptStoreFault('host-store-pending-clear-failed', err.message, { pendingFile });
    }
  }
}

/**
 * Permanently invalidate an acceptance version in host-controlled storage.
 * Writes an intent record BEFORE committing the tombstone so a crash or I/O
 * failure mid-commit leaves an explicit fault state rather than allowing reuse.
 */
export function recordPermanentInvalidation(cwd, { claimId, acceptanceVersion, reason, affectedPaths = [] }, options = {}) {
  const fsImpl = options.fs ?? fs;
  const root = resolveHostReceiptsDir(options);
  const base = claimRoot(root, cwd);
  const keyHash = sha256Hex(acceptanceVersion);
  const intentFile = path.join(base, 'invalidation-intents', `${keyHash}.json`);
  const invFile = path.join(base, 'invalidations', `${keyHash}.json`);
  const pendingFile = path.join(base, 'check-pending', `${keyHash}.json`);
  const at = (options.now ? new Date(options.now()) : new Date()).toISOString();

  const intent = {
    schema: 'pi-research-host.invalidation-intent.v1',
    cwd,
    claimId: claimId ?? null,
    acceptanceVersion,
    reason: String(reason ?? 'required_evidence_invalidated').slice(0, 500),
    affectedPaths: Array.isArray(affectedPaths) ? affectedPaths : [],
    recordedAt: at,
  };
  // Step 1: persist intent durably before committing tombstone.
  atomicWriteJson(intentFile, intent, fsImpl);

  // Allow injectable crash hook only if passed via internal fsImpl throwing on invalidations/ write.
  const tombstone = withDigest({
    schema: ACCEPTANCE_INVALIDATION_SCHEMA,
    protocolVersion: '1',
    trustedWriter: 'research-host',
    permanent: true,
    cwd,
    claimId: claimId ?? null,
    acceptanceVersion,
    reason: intent.reason,
    affectedPaths: intent.affectedPaths,
    invalidatedAt: at,
  });

  // Step 2: commit permanent tombstone atomically (if already exists, keep existing).
  const existing = readVerifiedJson(invFile, 128 * 1024, fsImpl);
  if (!existing) {
    atomicWriteJson(invFile, tombstone, fsImpl);
  }

  // Step 3: clear transient markers only AFTER tombstone is durable.
  for (const cleanup of [intentFile, pendingFile]) {
    try { fsImpl.unlinkSync(cleanup); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  }
  return existing ?? tombstone;
}
