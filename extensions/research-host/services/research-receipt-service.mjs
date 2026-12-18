/**
 * Host-controlled trusted receipt and claim-invalidation store.
 *
 * Writes immutable, atomically persisted receipts outside the project workspace:
 * - Stage 3 review input delivery, per-round execution, and run termination receipts
 * - Claim provenance receipts (author, review/juror, counterexample, objection resolution)
 * - Non-UI user publication confirmation & revocation receipts
 * - Permanent claim acceptance invalidation tombstones and crash-safe check markers
 *
 * Prompt delivery receipts in native-receipts.mjs never satisfy these schemas.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto';
import { atomicJson, maybeJson, privateDir } from '../session-host/files.mjs';

export const REVIEW_INPUT_DELIVERY_SCHEMA = 'pi-research-host.review-input-delivery.v1';
export const REVIEW_ROUND_RECEIPT_SCHEMA = 'pi-research-host.review-round-receipt.v1';
export const REVIEW_TERMINATION_RECEIPT_SCHEMA = 'pi-research-host.review-termination-receipt.v1';
export const EXECUTION_RECEIPT_SCHEMA = 'pi-research-host.execution-receipt.v1';
export const PUBLICATION_CONFIRMATION_SCHEMA = 'pi-research-host.publication-confirmation.v1';
export const PUBLICATION_REVOCATION_SCHEMA = 'pi-research-host.publication-revocation.v1';
export const ACCEPTANCE_INVALIDATION_SCHEMA = 'pi-research-host.acceptance-invalidation.v1';
export const COLD_READ_ISOLATION_SCHEMA = 'pi-research-host.cold-read-isolation.v1';
export const DISPATCH_TASK_EXECUTION_SCHEMA = 'pi-research-host.dispatch-task-execution.v1';
export const HOST_RECEIPT_PUBLIC_KEY_FILE = 'host-receipt-public.pem';

const SHA256_RE = /^sha256:[a-f0-9]{64}$/;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const RECEIPT_SUBDIRS = ['reviews', 'executions', 'cold-reads', 'dispatch-tasks', 'claims', 'pending-terminations'];

function assertNoSymlinkAncestors(targetPath) {
  const resolved = path.resolve(targetPath);
  let cursor = path.parse(resolved).root;
  for (const part of resolved.slice(cursor.length).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part);
    try {
      const stat = fs.lstatSync(cursor);
      if (stat.isSymbolicLink()) throw new Error('host-receipt-key-symlink');
    } catch (err) {
      if (err.code === 'ENOENT') return;
      throw err;
    }
  }
}

function canonicalJson(value) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'number') {
    if (!Number.isFinite(value)) throw new Error('receipt-non-finite-number');
    return Object.is(value, -0) ? '0' : JSON.stringify(value);
  }
  if (type === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map(item => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`;
  }
  if (type === 'object') {
    const keys = Object.keys(value).sort();
    const parts = [];
    for (const key of keys) {
      if (value[key] === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    }
    return `{${parts.join(',')}}`;
  }
  throw new Error('receipt-unsupported-type');
}

function sha256Hex(value) {
  return createHash('sha256').update(Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8')).digest('hex');
}

function sha256Prefixed(value) {
  return `sha256:${sha256Hex(value)}`;
}

function assertSafeId(value, label) {
  if (typeof value !== 'string' || !SAFE_ID_RE.test(value)) throw new Error(`invalid-${label}`);
  return value;
}

function assertSha256(value, label) {
  if (typeof value !== 'string' || !SHA256_RE.test(value)) throw new Error(`invalid-${label}`);
  return value;
}

function assertAbsolutePath(value, label) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || path.resolve(value) !== value) throw new Error(`invalid-${label}`);
  return value;
}

function assertNotTestMarked(input) {
  if (input?.testOnly === true || input?.isTest === true || input?.synthetic === true || input?.mock === true) {
    throw new Error('host-receipt-rejects-test-marker');
  }
}

function atomicRawFile(file, content) {
  privateDir(path.dirname(file));
  const previous = (() => { try { return fs.lstatSync(file); } catch (e) { if (e.code !== 'ENOENT') throw e; } })();
  if (previous && (!previous.isFile() || previous.isSymbolicLink())) throw new Error('host-receipt-file-unsafe');
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8'));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try { fs.renameSync(tmp, file); }
  catch (err) { fs.rmSync(tmp, { force: true }); throw err; }
  const dirFd = fs.openSync(path.dirname(file), 'r');
  try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
}

function writeExclusiveDurably(file, pem) {
  assertNoSymlinkAncestors(file);
  privateDir(path.dirname(file));
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    fs.writeFileSync(fd, Buffer.from(pem, 'utf8'));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  const dirFd = fs.openSync(path.dirname(file), 'r');
  try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
}

// Keep incomplete bytes outside the scanned outbox and the review directory.
// A crash can leave a private staging file, never a partially published claim.
function publishExclusiveRecord(root, file, record) {
  assertNoSymlinkAncestors(file);
  privateDir(path.dirname(file));
  const temp = path.join(root, '.receipt-staging', `${randomUUID()}.tmp`);
  try {
    writeExclusiveDurably(temp, JSON.stringify(record));
    fs.linkSync(temp, file);
    const fd = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } finally { fs.rmSync(temp, { force: true }); }
}

function readPrivateKeySafely(file) {
  assertNoSymlinkAncestors(file);
  const info = fs.lstatSync(file);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size <= 0 || info.size > 16 * 1024) {
    throw new Error('host-receipt-key-unsafe');
  }
  if ((info.mode & 0o077) !== 0) {
    throw new Error('host-receipt-key-permissions-unsafe');
  }
  if (typeof process.getuid === 'function' && info.uid !== process.getuid()) {
    throw new Error('host-receipt-key-owner-mismatch');
  }
  if (fs.realpathSync(file) !== file) {
    throw new Error('host-receipt-key-unsafe');
  }
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  let pem;
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino || opened.size !== info.size) {
      throw new Error('host-receipt-key-changed');
    }
    const buf = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < opened.size) {
      const n = fs.readSync(fd, buf, offset, opened.size - offset, offset);
      if (!n) break;
      offset += n;
    }
    if (offset !== opened.size) throw new Error('host-receipt-key-unreadable');
    pem = buf.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
  let privateKey;
  try {
    privateKey = createPrivateKey(pem);
  } catch {
    throw new Error('host-receipt-key-corrupt');
  }
  if (privateKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('host-receipt-key-unsupported-type');
  }
  return privateKey;
}

function hasExistingReceiptStoreState(root, pubFile) {
  try {
    fs.lstatSync(pubFile);
    return true;
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  for (const subdir of RECEIPT_SUBDIRS) {
    try {
      const target = path.join(root, subdir);
      const stat = fs.lstatSync(target);
      if (stat.isDirectory() && fs.readdirSync(target).length > 0) return true;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
  return false;
}

function loadOrCreateSigner(root, privateKeyFile) {
  // Always persist the Ed25519 private key on disk so restarts preserve keyId
  // and existing receipts stay verifiable. Never fall back to in-memory
  // ephemeral keys or silently rotate after a key load failure.
  const keyDir = path.basename(root) === 'research-receipts' ? path.join(path.dirname(root), 'local') : path.join(root, '.local');
  const keyFile = typeof privateKeyFile === 'string' && privateKeyFile.trim()
    ? assertAbsolutePath(path.resolve(privateKeyFile), 'receipt-private-key-file')
    : path.join(keyDir, 'receipt-signer.ed25519.pem');
  const pubFile = path.join(root, HOST_RECEIPT_PUBLIC_KEY_FILE);

  assertNoSymlinkAncestors(keyFile);
  assertNoSymlinkAncestors(pubFile);

  let keyExists = false;
  try {
    fs.lstatSync(keyFile);
    keyExists = true;
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }

  let privateKey;
  if (keyExists) {
    // Existing key file MUST load cleanly; any corruption/permission/symlink
    // error throws fail-closed instead of silently rotating keys.
    privateKey = readPrivateKeySafely(keyFile);
  } else {
    // If a public key or prior receipts already exist on disk, a missing
    // private key MUST fail closed — never generate a replacement signer.
    if (hasExistingReceiptStoreState(root, pubFile)) {
      throw new Error('host-receipt-private-key-missing-refusing-rotation');
    }
    const generated = generateKeyPairSync('ed25519');
    privateKey = generated.privateKey;
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString('utf8');
    writeExclusiveDurably(keyFile, pem);
  }

  const publicKey = createPublicKey(privateKey);
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString('utf8');
  const publicKeyDer = publicKey.export({ type: 'spki', format: 'der' });
  const keyId = `ed25519:${sha256Hex(publicKeyDer).slice(0, 24)}`;

  let writePub = true;
  try {
    const stat = fs.lstatSync(pubFile);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 16 * 1024) {
      throw new Error('host-receipt-public-key-unsafe');
    }
    const current = fs.readFileSync(pubFile, 'utf8');
    if (current !== publicKeyPem) {
      throw new Error('host-receipt-public-key-mismatch');
    }
    writePub = false;
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  if (writePub) {
    atomicRawFile(pubFile, publicKeyPem);
  }

  return { privateKey, publicKey, publicKeyPem, keyId, publicKeyFile: pubFile };
}

function signRecord(record, signer) {
  const {
    receiptDigest: _ignoredDigest,
    signatureAlg: _ignoredAlg,
    keyId: _ignoredKeyId,
    signature: _ignoredSig,
    ...body
  } = record;
  const receiptDigest = sha256Prefixed(canonicalJson(body));
  const payload = Buffer.from(canonicalJson({ ...body, receiptDigest }), 'utf8');
  const signature = cryptoSign(null, payload, signer.privateKey).toString('base64');
  return {
    ...body,
    receiptDigest,
    signatureAlg: 'ed25519',
    keyId: signer.keyId,
    signature,
  };
}

function verifiedReceipt(file, schema, signer) {
  const record = maybeJson(file, 256 * 1024);
  if (!record) throw new Error('termination-missing-receipt');
  const { receiptDigest, signatureAlg, keyId, signature, ...body } = record;
  if (body.schema !== schema || keyId !== signer.keyId || signatureAlg !== 'ed25519'
      || receiptDigest !== sha256Prefixed(canonicalJson(body)) || typeof signature !== 'string'
      || !cryptoVerify(null, Buffer.from(canonicalJson({ ...body, receiptDigest })), signer.publicKey, Buffer.from(signature, 'base64'))) {
    throw new Error('termination-invalid-receipt');
  }
  return record;
}

// Only the host's write time may differ on a retry. In particular, sharing a
// manifest does not make a different claim, model or human approval equivalent.
function replayReceipt(file, record, signer, timeField, conflict) {
  const existing = verifiedReceipt(file, record.schema, signer);
  const payload = ({ receiptDigest: _digest, signature: _signature, [timeField]: _timestamp, ...fields }) => canonicalJson(fields);
  if (payload(existing) !== payload(record)) throw new Error(conflict);
  return existing;
}

// A caller-supplied list is a claim about a run, not the source of truth.
function verifyRunFiles(dir, scope, rounds, signer, terminalState) {
  assertNoSymlinkAncestors(dir);
  const files = new Set();
  for (const ref of rounds) {
    const { round, childRunId } = ref;
    const stem = `round-${round}`;
    const delivery = verifiedReceipt(path.join(dir, `delivery-${stem}.json`), REVIEW_INPUT_DELIVERY_SCHEMA, signer);
    const receipt = verifiedReceipt(path.join(dir, `${stem}.json`), REVIEW_ROUND_RECEIPT_SCHEMA, signer);
    for (const row of [delivery, receipt]) {
      if (row.cwd !== scope.cwd || row.charterHash !== scope.charterHash || row.runId !== scope.runId
          || row.round !== round || row.childRunId !== childRunId) throw new Error('termination-round-binding-mismatch');
    }
    if (receipt.receiptDigest !== ref.receiptDigest || receipt.rawResponseDigest !== ref.rawResponseDigest
        || receipt.materialsDigest !== delivery.materialsDigest) throw new Error('termination-round-digest-mismatch');
    const raw = `${stem}.raw.${receipt.responseFormat === 'text/plain;charset=utf-8' ? 'txt' : 'json'}`;
    const file = path.join(dir, raw);
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.size !== receipt.rawResponseBytes || sha256Prefixed(fs.readFileSync(file)) !== ref.rawResponseDigest) {
      throw new Error('termination-raw-response-mismatch');
    }
    files.add(`delivery-${stem}.json`); files.add(`${stem}.json`); files.add(raw);
  }
  const extra = fs.existsSync(dir) ? fs.readdirSync(dir).filter(name => /^(delivery-)?round-/.test(name) && !files.has(name)) : [];
  if (!extra.length) return null;
  const next = rounds.length + 1;
  if (['failed', 'aborted', 'blocked', 'truncated'].includes(terminalState) && extra.length === 1 && extra[0] === `delivery-round-${next}.json`) {
    const row = verifiedReceipt(path.join(dir, extra[0]), REVIEW_INPUT_DELIVERY_SCHEMA, signer);
    if (row.cwd === scope.cwd && row.charterHash === scope.charterHash && row.runId === scope.runId && row.round === next) return row.receiptDigest;
  }
  throw new Error('termination-incomplete-round-list');
}

export function createResearchReceiptService({ directory, privateKeyFile, now = () => new Date() }) {
  assertAbsolutePath(directory, 'receipt-directory');
  const root = path.resolve(directory);
  const signer = loadOrCreateSigner(root, privateKeyFile);

  const reviewRunDir = (cwd, charterHash, runId) => path.join(
    root, 'reviews', sha256Hex(JSON.stringify([cwd, charterHash])), sha256Hex(runId),
  );
  const executionDir = (cwd, charterHash) => path.join(
    root, 'executions', sha256Hex(JSON.stringify([cwd, charterHash])),
  );
  const coldReadDir = (cwd, charterHash) => path.join(
    root, 'cold-reads', sha256Hex(JSON.stringify([cwd, charterHash])),
  );
  const dispatchTaskDir = (cwd, charterHash) => path.join(
    root, 'dispatch-tasks', sha256Hex(JSON.stringify([cwd, charterHash])),
  );
  const claimDir = cwd => path.join(root, 'claims', sha256Hex(cwd));
  const authorSchema = 'pi-research-host.review-authors.v1';
  const inputSchema = 'pi-research-host.review-input-authors.v1';
  function reviewAuthors({ cwd, charterHash, runId, materialsDigest, initial = false }) {
    const dir = reviewRunDir(cwd, charterHash, runId);
    assertNoSymlinkAncestors(dir);
    const file = path.join(dir, initial ? 'input-authors.json' : 'authors.json');
    if (!fs.existsSync(file)) return null;
    const row = verifiedReceipt(file, initial ? inputSchema : authorSchema, signer);
    if (row.cwd !== cwd || row.charterHash !== charterHash || row.runId !== runId || row.materialsDigest !== materialsDigest
        || !row.authors?.length) throw new Error('author-binding-conflict');
    if (fs.readdirSync(dir).some(name => name !== path.basename(file) && name !== 'launch.json')) throw new Error('review-run-already-started');
    return row;
  }

  const pendingDir = path.join(root, 'pending-terminations');
  const pendingPath = ({ cwd, charterHash, runId }) => path.join(pendingDir, `${sha256Hex(JSON.stringify([cwd, charterHash, runId]))}.json`);
  // A crash between link and unlink can leave our private staging name on
  // the same inode. Never remove an unrelated link or relax strict readers.
  function dropStagingLinks(file) {
    const info = fs.lstatSync(file);
    if (!info.isFile()) throw new Error('host-receipt-file-unsafe');
    if (info.nlink === 1) return;
    const stage = path.join(root, '.receipt-staging');
    assertNoSymlinkAncestors(stage);
    if (!fs.existsSync(stage)) return;
    for (const name of fs.readdirSync(stage)) {
      if (!/^[0-9a-f-]{36}\.tmp$/.test(name)) continue;
      const source = path.join(stage, name);
      const entry = fs.lstatSync(source, { throwIfNoEntry: false });
      if (entry?.dev === info.dev && entry.ino === info.ino) fs.rmSync(source, { force: true });
    }
    const fd = fs.openSync(stage, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  }
  function commitTermination(pending) {
    const row = verifiedReceipt(pending, REVIEW_TERMINATION_RECEIPT_SCHEMA, signer);
    if (pendingPath(row) !== pending) throw new Error('termination-pending-scope-mismatch');
    const dir = reviewRunDir(row.cwd, row.charterHash, row.runId);
    const incomplete = verifyRunFiles(dir, row, row.roundReceiptDigests, signer, row.terminalState);
    if (incomplete !== (row.incompleteDeliveryDigest ?? null)) throw new Error('termination-pending-delivery-mismatch');
    const file = path.join(dir, 'termination.json');
    privateDir(dir);
    dropStagingLinks(pending);
    const info = fs.lstatSync(pending);
    const published = fs.lstatSync(file, { throwIfNoEntry: false });
    const same = published?.dev === info.dev && published.ino === info.ino;
    if (info.nlink !== (same ? 2 : 1)) throw new Error('termination-unexpected-hardlink');
    // A hard link publishes the already fsynced, signed record without replacing
    // another writer's decision. Recovery never launches a worker or re-signs.
    try { fs.linkSync(pending, file); }
    catch (error) {
      if (error.code !== 'EEXIST' && !(error.code === 'ENOENT' && fs.existsSync(file))) throw error;
    }
    // Another writer may already have published the same facts with a different
    // signing time and removed the first outbox entry. Keep its original bytes.
    let final;
    try { final = replayReceipt(file, row, signer, 'endedAt', 'review-termination-conflict'); }
    catch (error) {
      if (error.message !== 'review-termination-conflict') throw error;
      const winner = verifiedReceipt(file, REVIEW_TERMINATION_RECEIPT_SCHEMA, signer);
      if (pendingPath(winner) !== pending || fs.lstatSync(file).nlink !== 1) throw error;
      const extra = verifyRunFiles(dir, winner, winner.roundReceiptDigests, signer, winner.terminalState);
      if (extra !== (winner.incompleteDeliveryDigest ?? null)) throw error;
      // Retain the losing signed bytes for diagnosis, outside the tick queue.
      const conflictDir = path.join(root, 'termination-conflicts');
      assertNoSymlinkAncestors(conflictDir); privateDir(conflictDir);
      const current = fs.lstatSync(pending, { throwIfNoEntry:false });
      if (current?.dev === info.dev && current.ino === info.ino) {
        fs.renameSync(pending, path.join(conflictDir, `${row.receiptDigest.slice(7)}-${randomUUID()}.json`));
        for (const target of [conflictDir, pendingDir]) {
          const descriptor = fs.openSync(target, 'r');
          try { fs.fsyncSync(descriptor); } finally { fs.closeSync(descriptor); }
        }
      }
      throw error;
    }
    const fd = fs.openSync(dir, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    if (fs.existsSync(pending)) {
      const current = maybeJson(pending, 256 * 1024);
      if (current?.receiptDigest === row.receiptDigest) fs.rmSync(pending, { force: true });
    }
    const queue = fs.openSync(pendingDir, 'r');
    try { fs.fsyncSync(queue); } finally { fs.closeSync(queue); }
    if (fs.lstatSync(file).nlink !== 1) throw new Error('termination-unexpected-hardlink');
    return final;
  }
  return {
    directory: root,
    keyId: signer.keyId,
    publicKeyPem: signer.publicKeyPem,
    publicKeyFile: signer.publicKeyFile,

    reviewAuthors,
    claimReviewLaunch({ cwd, charterHash, runId, requestId, parentSessionId, materialsDigest, initial }) {
      const scope = { cwd: assertAbsolutePath(cwd, 'cwd'), charterHash: assertSha256(charterHash, 'charterHash'), runId: assertSafeId(runId, 'runId') };
      const authors = reviewAuthors({ ...scope, materialsDigest, initial });
      if (!authors) throw new Error('missing-review-authors');
      const claim = signRecord({ schema: 'pi-research-host.review-launch.v1', ...scope, materialsDigest,
        requestId: assertSafeId(requestId, 'requestId'), parentSessionId: assertSafeId(parentSessionId, 'parentSessionId'),
        authorDigest: authors.receiptDigest, claimedAt: now().toISOString() }, signer);
      const file = path.join(reviewRunDir(cwd, charterHash, runId), 'launch.json');
      try { publishExclusiveRecord(root, file, claim); }
      catch (error) {
        if (error.code === 'EEXIST') throw new Error('review-run-already-claimed');
        if (fs.existsSync(file)) {
          const saved = verifiedReceipt(file, claim.schema, signer);
          if (saved.receiptDigest !== claim.receiptDigest || saved.requestId !== claim.requestId) {
            throw Object.assign(new Error('review-run-already-claimed'), { retrySafe:false });
          }
          throw Object.assign(new Error('review-launch-claim-unconfirmed', { cause:error }),
            { requestId:saved.requestId, retrySafe:false });
        }
        throw error;
      }
      return claim;
    },
    recoverReviewTerminations() {
      assertNoSymlinkAncestors(pendingDir);
      const result = { recovered: 0, failures: [] };
      if (!fs.existsSync(pendingDir)) return result;
      for (const name of fs.readdirSync(pendingDir)) {
        if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
        try { commitTermination(path.join(pendingDir, name)); result.recovered++; }
        catch (error) { result.failures.push({ name, error: error.code ?? error.message }); }
      }
      return result;
    },
    // Host-only, never a user tool. A pre-existing run cannot be retroactively attributed.
    recordReviewAuthors(input) {
      assertNotTestMarked(input);
      const cwd = assertAbsolutePath(input.cwd, 'cwd');
      const charterHash = assertSha256(input.charterHash, 'charterHash');
      const runId = assertSafeId(input.runId, 'runId');
      const materialsDigest = assertSha256(input.materialsDigest, 'materialsDigest');
      if (!Array.isArray(input.authors) || !input.authors.length) throw new Error('missing-review-authors');
      const authors = input.authors.map(author => {
        assertNotTestMarked(author);
        if (!author.observedProvider?.trim() || !author.observedModel?.trim()) throw new Error('missing-author-observation');
        return { childRunId: assertSafeId(author.childRunId, 'childRunId'), observedProvider: author.observedProvider, observedModel: author.observedModel };
      });
      const dir = reviewRunDir(cwd, charterHash, runId);
      assertNoSymlinkAncestors(dir);
      const initial = input.initial === true;
      const file = path.join(dir, initial ? 'input-authors.json' : 'authors.json');
      const schema = initial ? inputSchema : authorSchema;
      if (fs.existsSync(file)) {
        const existing = verifiedReceipt(file, schema, signer);
        const original = existing.initialAuthorDigest ? verifiedReceipt(path.join(dir, 'input-authors.json'), inputSchema, signer) : null;
        if (existing.runId !== runId || existing.cwd !== cwd || existing.charterHash !== charterHash
            || existing.materialsDigest !== materialsDigest || existing.initialMaterialsDigest !== input.initialMaterialsDigest
            || original?.receiptDigest !== existing.initialAuthorDigest
            || canonicalJson(existing.outputBindings ?? null) !== canonicalJson(input.outputBindings ?? null)
            || canonicalJson(existing.authors) !== canonicalJson(original ? [...original.authors, ...authors] : authors)) {
          throw new Error('author-binding-conflict');
        }
        return existing;
      }
      const source = !initial && input.initialMaterialsDigest ? reviewAuthors({ cwd, charterHash, runId, materialsDigest: input.initialMaterialsDigest, initial: true }) : null;
      if (input.initialMaterialsDigest && !source) throw new Error('missing-initial-authors');
      if (!source && fs.existsSync(dir) && fs.readdirSync(dir).length) throw new Error('author-binding-too-late');
      if (source && (!Array.isArray(input.outputBindings) || !input.outputBindings.length || input.outputBindings.some(row =>
          !authors.some(author => author.childRunId === row.childRunId) || !SHA256_RE.test(row.executionDigest) || !SHA256_RE.test(row.sha256)
          || !Number.isSafeInteger(row.bytes) || row.bytes <= 0 || !row.path))) throw new Error('invalid-stage2-binding');
      const record = signRecord({ schema, trustedWriter: 'research-host', cwd, charterHash, runId, materialsDigest,
        authors: source ? [...source.authors, ...authors] : authors,
        ...(source ? { initialAuthorDigest: source.receiptDigest, initialMaterialsDigest: source.materialsDigest, outputBindings: input.outputBindings } : {}) }, signer);
      atomicJson(file, record);
      return record;
    },

    /**
     * Record the exact input bundle and previous-memory bytes delivered by the
     * host to a Stage 3 reviewer child run. Delivery proves input transfer,
     * not model comprehension.
     */
    recordReviewInputDelivery(input) {
      assertNotTestMarked(input);
      const cwd = assertAbsolutePath(input.cwd, 'cwd');
      const charterHash = assertSha256(input.charterHash, 'charterHash');
      const runId = assertSafeId(input.runId, 'runId');
      const childRunId = assertSafeId(input.childRunId, 'childRunId');
      const round = Number(input.round);
      if (!Number.isInteger(round) || round < 1) throw new Error('invalid-round');
      const materialsDigest = assertSha256(input.materialsDigest, 'materialsDigest');
      const inputDigest = typeof input.inputDigest === 'string' && SHA256_RE.test(input.inputDigest)
        ? input.inputDigest
        : sha256Prefixed(Buffer.from(String(input.inputBytes ?? ''), 'utf8'));

      let previousMemoryDigest = null;
      let previousMemoryBytes = 0;
      if (round === 1) {
        if (input.previousMemoryDigest !== undefined && input.previousMemoryDigest !== null) {
          throw new Error('round-1-previous-memory-must-be-empty');
        }
        if (typeof input.previousMemoryBytes === 'string' && input.previousMemoryBytes.length > 0) {
          throw new Error('round-1-previous-memory-must-be-empty');
        }
      } else {
        if (typeof input.previousMemoryDigest === 'string' && SHA256_RE.test(input.previousMemoryDigest)) {
          previousMemoryDigest = input.previousMemoryDigest;
          previousMemoryBytes = Number.isSafeInteger(input.previousMemoryBytesCount) ? input.previousMemoryBytesCount : 0;
        } else if (typeof input.previousMemoryRaw === 'string') {
          const buf = Buffer.from(input.previousMemoryRaw, 'utf8');
          previousMemoryDigest = sha256Prefixed(buf);
          previousMemoryBytes = buf.length;
        } else {
          throw new Error('round-gt-1-requires-previous-memory-digest');
        }
      }

      const materials = Array.isArray(input.materials) ? input.materials.map(m => ({
        path: String(m.path ?? ''),
        sha256: assertSha256(m.sha256, 'material-sha256'),
        bytes: Number(m.bytes ?? 0),
        role: String(m.role ?? 'artifact'),
        ...(typeof m.snapshotFile === 'string' && m.snapshotFile ? { snapshotFile: m.snapshotFile } : {}),
        ...(typeof m.snapshotPath === 'string' && m.snapshotPath ? { snapshotPath: m.snapshotPath } : {}),
      })) : [];
      const immutableSnapshotDir = typeof input.immutableSnapshotDir === 'string' && input.immutableSnapshotDir.trim()
        ? assertAbsolutePath(path.resolve(input.immutableSnapshotDir), 'immutableSnapshotDir')
        : null;
      const defaultMode = immutableSnapshotDir ? 'immutable_snapshot' : 'delivered_bytes';
      const inputDeliveryMode = typeof input.inputDeliveryMode === 'string' && input.inputDeliveryMode.trim() || defaultMode;
      const deliveredPromptDigest = typeof input.deliveredPromptDigest === 'string' && SHA256_RE.test(input.deliveredPromptDigest)
        ? input.deliveredPromptDigest
        : null;
      const deliveredPromptBytes = Number.isSafeInteger(input.deliveredPromptBytes) && input.deliveredPromptBytes >= 0
        ? input.deliveredPromptBytes
        : null;
      const promptWrapper = typeof input.promptWrapper === 'string' && input.promptWrapper.length > 0
        ? input.promptWrapper.slice(0, 64)
        : null;

      const record = signRecord({
        schema: REVIEW_INPUT_DELIVERY_SCHEMA,
        protocolVersion: '1',
        trustedWriter: 'research-host',
        cwd,
        charterHash,
        runId,
        round,
        childRunId,
        inputDeliveryMode,
        ...(typeof input.materialsBindingMode === 'string' && input.materialsBindingMode.trim() ? { materialsBindingMode: input.materialsBindingMode.trim() } : {}),
        ...(immutableSnapshotDir ? { immutableSnapshotDir } : {}),
        ...(input.requireLiveMaterialsUnchanged === true ? { requireLiveMaterialsUnchanged: true } : {}),
        materials,
        materialsDigest,
        inputDigest,
        ...(input.expandedTaskDigest ? { expandedTaskDigest: assertSha256(input.expandedTaskDigest, 'expandedTaskDigest') } : {}),
        ...(deliveredPromptDigest ? { deliveredPromptDigest } : {}),
        ...(deliveredPromptBytes === null ? {} : { deliveredPromptBytes }),
        ...(promptWrapper ? { promptWrapper } : {}),
        previousMemoryDigest,
        previousMemoryBytes,
        deliveryProvesUnderstanding: false,
        deliveredAt: now().toISOString(),
      }, signer);

      const dir = reviewRunDir(cwd, charterHash, runId);
      const file = path.join(dir, `delivery-round-${round}.json`);
      if (fs.existsSync(file)) return replayReceipt(file, record, signer, 'deliveredAt', 'review-input-delivery-conflict');
      if (fs.existsSync(path.join(dir, 'termination.json')) || fs.existsSync(pendingPath(record))) throw new Error('review-run-already-terminated');
      atomicJson(file, record);
      return record;
    },

    /**
     * Record a host-observed per-round Stage 3 reviewer execution receipt plus
     * the immutable raw response original bytes (verbatim UTF-8 text or RFC 8785
     * canonical JSON).
     */
    recordReviewRoundReceipt(input) {
      assertNotTestMarked(input);
      const cwd = assertAbsolutePath(input.cwd, 'cwd');
      const charterHash = assertSha256(input.charterHash, 'charterHash');
      const runId = assertSafeId(input.runId, 'runId');
      const childRunId = assertSafeId(input.childRunId, 'childRunId');
      const round = Number(input.round);
      if (!Number.isInteger(round) || round < 1) throw new Error('invalid-round');
      const materialsDigest = assertSha256(input.materialsDigest, 'materialsDigest');
      const responseFormat = input.responseFormat;
      if (!['text/plain;charset=utf-8', 'application/json;canonical=rfc8785'].includes(responseFormat)) {
        throw new Error('invalid-response-format');
      }

      let rawBytes;
      if (responseFormat === 'text/plain;charset=utf-8') {
        if (typeof input.rawResponse !== 'string') throw new Error('raw-text-response-required');
        rawBytes = Buffer.from(input.rawResponse, 'utf8');
      } else {
        if (typeof input.rawResponse === 'string') {
          const parsed = JSON.parse(input.rawResponse);
          const canon = canonicalJson(parsed);
          if (input.rawResponse !== canon) throw new Error('structured-response-must-be-rfc8785-canonical');
          rawBytes = Buffer.from(canon, 'utf8');
        } else if (input.structuredResponse && typeof input.structuredResponse === 'object') {
          rawBytes = Buffer.from(canonicalJson(input.structuredResponse), 'utf8');
        } else {
          throw new Error('structured-response-required');
        }
      }
      const rawResponseDigest = sha256Prefixed(rawBytes);

      let producedMemoryDigest = null;
      if (input.producedMemoryDigest != null) producedMemoryDigest = assertSha256(input.producedMemoryDigest, 'producedMemoryDigest');
      else if (typeof input.producedMemoryRaw === 'string') producedMemoryDigest = sha256Prefixed(Buffer.from(input.producedMemoryRaw, 'utf8'));

      const observedProvider = typeof input.observedProvider === 'string' && input.observedProvider.trim()
        ? input.observedProvider.trim() : null;
      const observedModel = typeof input.observedModel === 'string' && input.observedModel.trim()
        ? input.observedModel.trim() : null;
      const requestedProvider = typeof input.requestedProvider === 'string' && input.requestedProvider.trim()
        ? input.requestedProvider.trim() : null;
      const requestedModel = typeof input.requestedModel === 'string' && input.requestedModel.trim()
        ? input.requestedModel.trim() : null;

      const routeMismatch = Boolean(input.routeMismatch === true || (
        requestedModel && observedModel && requestedModel.toLowerCase() !== observedModel.toLowerCase()
      ));

      const record = signRecord({
        schema: REVIEW_ROUND_RECEIPT_SCHEMA,
        protocolVersion: '1',
        trustedWriter: 'research-host',
        cwd,
        charterHash,
        runId,
        round,
        childRunId,
        ok: input.ok === true,
        requestedProvider,
        requestedModel,
        observedProvider,
        observedModel,
        routeMismatch,
        routeMismatchResolution: input.routeMismatchResolution ?? null,
        materialsDigest,
        responseFormat,
        responseFormatVersion: '1',
        rawResponseDigest,
        rawResponseBytes: rawBytes.length,
        producedMemoryDigest,
        completedAt: now().toISOString(),
      }, signer);

      const dir = reviewRunDir(cwd, charterHash, runId);
      const file = path.join(dir, `round-${round}.json`);
      const ext = responseFormat === 'text/plain;charset=utf-8' ? 'txt' : 'json';
      const artifactFile = path.join(dir, `round-${round}.raw.${ext}`);
      if (fs.existsSync(file)) {
        const existing = replayReceipt(file, record, signer, 'completedAt', 'review-round-receipt-conflict');
        const info = fs.lstatSync(artifactFile);
        if (!info.isFile() || info.size !== rawBytes.length || !fs.readFileSync(artifactFile).equals(rawBytes)) {
          throw new Error('review-round-artifact-conflict');
        }
        return existing;
      }
      if (fs.existsSync(path.join(dir, 'termination.json')) || fs.existsSync(pendingPath(record))) throw new Error('review-run-already-terminated');
      atomicRawFile(artifactFile, rawBytes);
      atomicJson(file, record);
      return record;
    },

    /**
     * Record the trusted host run manager's termination receipt binding the
     * exact ordered round list, final digest, and terminal state.
     */
    recordReviewRunTermination(input) {
      assertNotTestMarked(input);
      const cwd = assertAbsolutePath(input.cwd, 'cwd');
      const charterHash = assertSha256(input.charterHash, 'charterHash');
      const runId = assertSafeId(input.runId, 'runId');
      const terminalState = input.terminalState;
      if (!['converged', 'max_rounds_reached', 'blocked', 'failed', 'truncated', 'aborted'].includes(terminalState)) {
        throw new Error('invalid-terminal-state');
      }
      const roundReceipts = Array.isArray(input.roundReceiptDigests) ? input.roundReceiptDigests : [];
      const normalizedRounds = roundReceipts.map((item, idx) => {
        const r = item?.round;
        if (r !== idx + 1) throw new Error('termination-round-sequence-invalid');
        return {
          round: r,
          childRunId: assertSafeId(item.childRunId, 'childRunId'),
          receiptDigest: assertSha256(item.receiptDigest, 'receiptDigest'),
          rawResponseDigest: assertSha256(item.rawResponseDigest, 'rawResponseDigest'),
        };
      });
      const completedRounds = normalizedRounds.length;
      const maxRounds = input.maxRounds ?? 4;
      if (!Number.isSafeInteger(maxRounds) || maxRounds < 1 || completedRounds > maxRounds
          || (!completedRounds && ['converged', 'max_rounds_reached'].includes(terminalState))) {
        throw new Error('termination-invalid-round-count');
      }
      if (input.completedRounds !== undefined && input.completedRounds !== completedRounds) {
        throw new Error('termination-completed-rounds-mismatch');
      }
      const finalRoundDigest = completedRounds > 0
        ? normalizedRounds[completedRounds - 1].receiptDigest
        : null;
      if (input.finalRoundDigest !== undefined && input.finalRoundDigest !== finalRoundDigest) {
        throw new Error('termination-final-round-digest-mismatch');
      }

      const dir = reviewRunDir(cwd, charterHash, runId);
      const incompleteDeliveryDigest = verifyRunFiles(dir, { cwd, charterHash, runId }, normalizedRounds, signer, terminalState);
      const record = signRecord({
        schema: REVIEW_TERMINATION_RECEIPT_SCHEMA,
        protocolVersion: '1',
        trustedWriter: 'research-host-run-manager',
        cwd,
        charterHash,
        runId,
        stageDir: typeof input.stageDir === 'string' && input.stageDir.trim() ? input.stageDir.trim() : 'review-stage',
        completedRounds,
        maxRounds,
        ...(incompleteDeliveryDigest ? { incompleteDeliveryDigest } : {}),
        roundReceiptDigests: normalizedRounds,
        finalRoundDigest,
        terminalState,
        terminationReason: typeof input.terminationReason === 'string' ? input.terminationReason.slice(0, 500) : terminalState,
        endedAt: now().toISOString(),
      }, signer);

      const file = path.join(dir, 'termination.json');
      if (fs.existsSync(file)) {
        const existing = verifiedReceipt(file, REVIEW_TERMINATION_RECEIPT_SCHEMA, signer);
        const fields = ['cwd', 'charterHash', 'runId', 'stageDir', 'terminalState', 'terminationReason', 'completedRounds', 'maxRounds', 'roundReceiptDigests', 'finalRoundDigest'];
        if (existing.incompleteDeliveryDigest !== record.incompleteDeliveryDigest || fields.some(key => canonicalJson(existing[key]) !== canonicalJson(record[key]))) {
          throw new Error('review-termination-conflict');
        }
        return existing;
      }
      const pending = pendingPath(record);
      try {
        try { publishExclusiveRecord(root, pending, record); }
        catch (error) {
          if (error.code !== 'EEXIST') throw error;
          replayReceipt(pending, record, signer, 'endedAt', 'review-termination-conflict');
        }
        const final = commitTermination(pending);
        if (final.receiptDigest !== record.receiptDigest) return replayReceipt(file, record, signer, 'endedAt', 'review-termination-conflict');
        return final;
      } catch (error) {
        if ((error.code === 'ENOENT' || error.message === 'termination-missing-receipt') && fs.existsSync(file)) {
          return replayReceipt(file, record, signer, 'endedAt', 'review-termination-conflict');
        }
        throw error;
      }
    },

    /** Record a host-verified provenance receipt for claim author / review / counterexample / objection resolution. */
    recordExecutionReceipt(input) {
      assertNotTestMarked(input);
      const cwd = assertAbsolutePath(input.cwd, 'cwd');
      const charterHash = assertSha256(input.charterHash, 'charterHash');
      const receiptId = assertSafeId(input.receiptId, 'receiptId');
      const kind = input.kind;
      if (!['author', 'review', 'counterexample', 'objection_resolution'].includes(kind)) {
        throw new Error('invalid-execution-receipt-kind');
      }
      const claimId = assertSafeId(input.claimId, 'claimId');
      const claimRevision = Number(input.claimRevision);
      if (!Number.isInteger(claimRevision) || claimRevision < 1) throw new Error('invalid-claim-revision');
      const manifestDigest = assertSha256(input.manifestDigest, 'manifestDigest');
      const executionStatus = input.executionStatus;
      if (!['completed', 'failed', 'blocked', 'timed_out'].includes(executionStatus)) {
        throw new Error('invalid-execution-status');
      }

      const observedProvider = typeof input.observedProvider === 'string' && input.observedProvider.trim()
        ? input.observedProvider.trim() : null;
      const observedModel = typeof input.observedModel === 'string' && input.observedModel.trim()
        ? input.observedModel.trim() : null;
      const requestedProvider = typeof input.requestedProvider === 'string' && input.requestedProvider.trim()
        ? input.requestedProvider.trim() : null;
      const requestedModel = typeof input.requestedModel === 'string' && input.requestedModel.trim()
        ? input.requestedModel.trim() : null;
      const routeMismatch = Boolean(input.routeMismatch === true || (
        requestedModel && observedModel && requestedModel.toLowerCase() !== observedModel.toLowerCase()
      ));

      const record = signRecord({
        schema: EXECUTION_RECEIPT_SCHEMA,
        protocolVersion: '1',
        receiptSource: 'research-host',
        trustedWriter: 'research-host',
        receiptId,
        kind,
        cwd,
        charterHash,
        claimId,
        claimRevision,
        manifestDigest,
        executionStatus,
        requestedProvider,
        requestedModel,
        observedProvider,
        observedModel,
        routeMismatch,
        routeMismatchResolution: input.routeMismatchResolution ?? null,
        ...(kind === 'review' ? {
          reviewerId: typeof input.reviewerId === 'string' ? input.reviewerId : receiptId,
          verdict: input.verdict ?? 'undetermined',
          substantiveObjections: Array.isArray(input.substantiveObjections) ? input.substantiveObjections : [],
          unresolvedObligations: Array.isArray(input.unresolvedObligations) ? input.unresolvedObligations : [],
        } : {}),
        ...(kind === 'counterexample' ? {
          scope: typeof input.scope === 'string' ? input.scope : '',
          scopeDigest: typeof input.scopeDigest === 'string' && SHA256_RE.test(input.scopeDigest)
            ? input.scopeDigest
            : sha256Prefixed(String(input.scope ?? '')),
          scientificOutcome: input.scientificOutcome ?? null,
          counterexamples: Array.isArray(input.counterexamples) ? input.counterexamples : [],
        } : {}),
        ...(kind === 'objection_resolution' ? {
          objectionId: assertSafeId(input.objectionId, 'objectionId'),
          targetReviewReceiptId: assertSafeId(input.targetReviewReceiptId, 'targetReviewReceiptId'),
          evidenceManifestDigest: assertSha256(input.evidenceManifestDigest ?? manifestDigest, 'evidenceManifestDigest'),
          independentReviewReceiptId: assertSafeId(input.independentReviewReceiptId, 'independentReviewReceiptId'),
          outcome: input.outcome ?? 'unresolved',
        } : {}),
        recordedAt: now().toISOString(),
      }, signer);

      const file = path.join(executionDir(cwd, charterHash), `${sha256Hex(receiptId)}.json`);
      if (fs.existsSync(file)) return replayReceipt(file, record, signer, 'recordedAt', 'execution-receipt-conflict');
      atomicJson(file, record);
      return record;
    },

    /** Record a trusted host-side non-UI user publication confirmation receipt. */
    recordPublicationConfirmationReceipt(input) {
      assertNotTestMarked(input);
      const cwd = assertAbsolutePath(input.cwd, 'cwd');
      const charterHash = assertSha256(input.charterHash, 'charterHash');
      const receiptId = assertSafeId(input.receiptId, 'receiptId');
      const claimId = assertSafeId(input.claimId, 'claimId');
      const claimRevision = Number(input.claimRevision);
      if (!Number.isInteger(claimRevision) || claimRevision < 1) throw new Error('invalid-claim-revision');
      const manifestDigest = assertSha256(input.manifestDigest, 'manifestDigest');
      const acceptanceVersion = assertSafeId(input.acceptanceVersion, 'acceptanceVersion');
      if (typeof input.purpose !== 'string' || !input.purpose.trim()) throw new Error('invalid-purpose');
      if (typeof input.target !== 'string' || !input.target.trim()) throw new Error('invalid-target');
      if (typeof input.confirmedBy !== 'string' || !input.confirmedBy.trim()) throw new Error('invalid-confirmed-by');

      const record = signRecord({
        schema: PUBLICATION_CONFIRMATION_SCHEMA,
        protocolVersion: '1',
        trustedWriter: 'research-host-operator',
        receiptId,
        cwd,
        charterHash,
        claimId,
        claimRevision,
        manifestDigest,
        acceptanceVersion,
        purpose: input.purpose.trim(),
        target: input.target.trim(),
        confirmedBy: input.confirmedBy.trim(),
        channel: typeof input.channel === 'string' && input.channel.trim() ? input.channel.trim() : 'host-operator-confirmation',
        expiresAt: typeof input.expiresAt === 'string' ? input.expiresAt : null,
        confirmedAt: now().toISOString(),
      }, signer);

      const file = path.join(claimDir(cwd), 'confirmations', `${sha256Hex(receiptId)}.json`);
      if (fs.existsSync(file)) return replayReceipt(file, record, signer, 'confirmedAt', 'publication-confirmation-conflict');
      atomicJson(file, record);
      return record;
    },

    /** Permanently revoke a publication authorization or confirmation receipt in host storage. */
    revokePublication(input) {
      const cwd = assertAbsolutePath(input.cwd, 'cwd');
      const key = assertSafeId(input.authorizationId ?? input.acceptanceVersion, 'revocation-key');
      const record = signRecord({
        schema: PUBLICATION_REVOCATION_SCHEMA,
        protocolVersion: '1',
        trustedWriter: 'research-host',
        cwd,
        key,
        authorizationId: input.authorizationId ?? null,
        acceptanceVersion: input.acceptanceVersion ?? null,
        confirmationReceiptId: input.confirmationReceiptId ?? null,
        reason: typeof input.reason === 'string' && input.reason.trim() ? input.reason.trim().slice(0, 500) : 'revoked',
        revokedAt: now().toISOString(),
      }, signer);
      const file = path.join(claimDir(cwd), 'revocations', `${sha256Hex(key)}.json`);
      atomicJson(file, record);
      return record;
    },

    /** Permanently invalidate an acceptance version in host storage. Irreversible. */
    commitAcceptanceInvalidation(input) {
      const cwd = assertAbsolutePath(input.cwd, 'cwd');
      const acceptanceVersion = assertSafeId(input.acceptanceVersion, 'acceptanceVersion');
      const record = signRecord({
        schema: ACCEPTANCE_INVALIDATION_SCHEMA,
        protocolVersion: '1',
        trustedWriter: 'research-host',
        permanent: true,
        cwd,
        claimId: input.claimId ?? null,
        acceptanceVersion,
        reason: typeof input.reason === 'string' && input.reason.trim() ? input.reason.trim().slice(0, 500) : 'required_evidence_invalidated',
        affectedPaths: Array.isArray(input.affectedPaths) ? input.affectedPaths : [],
        invalidatedAt: now().toISOString(),
      }, signer);
      const dir = path.join(claimDir(cwd), 'invalidations');
      const file = path.join(dir, `${sha256Hex(acceptanceVersion)}.json`);
      const existing = maybeJson(file, 128 * 1024);
      if (existing) return existing;
      atomicJson(file, record);
      return record;
    },

    /**
     * Record a host-signed cold-read isolation attestation when the host itself
     * spawns an isolated blind-reader session with zero author memory/workflow
     * digest injected. Tool-supplied isolationProof parameters can never forge this.
     */
    recordColdReadIsolationReceipt(input) {
      assertNotTestMarked(input);
      const cwd = assertAbsolutePath(input.cwd, 'cwd');
      const charterHash = assertSha256(input.charterHash, 'charterHash');
      const receiptId = assertSafeId(input.receiptId ?? `cold-read-${randomUUID().replace(/-/g, '').slice(0, 20)}`, 'receiptId');
      const sessionId = typeof input.sessionId === 'string' && SAFE_ID_RE.test(input.sessionId) ? input.sessionId : null;
      if (
        !sessionId
        || input.guaranteed !== true
        || input.isolatedContext !== true
        || input.noAuthorMemoryInjected !== true
        || input.authorMemoryPathsBlocked !== true
        || input.crossProjectBlocked !== true
        || input.unauthorizedToolsBlocked !== true
        || input.workflowDigestWithheld !== true
      ) {
        throw new Error('cold-read-isolation-not-guaranteed');
      }
      const record = signRecord({
        schema: COLD_READ_ISOLATION_SCHEMA,
        protocolVersion: '1',
        trustedWriter: 'research-host',
        receiptId,
        cwd,
        charterHash,
        sessionId,
        parentSessionId: typeof input.parentSessionId === 'string' && SAFE_ID_RE.test(input.parentSessionId) ? input.parentSessionId : null,
        spawnToken: typeof input.spawnToken === 'string' && SAFE_ID_RE.test(input.spawnToken) ? input.spawnToken : null,
        role: typeof input.role === 'string' && input.role.trim() ? input.role.trim() : 'blind-reader',
        guaranteed: true,
        isolatedContext: true,
        noAuthorMemoryInjected: true,
        authorMemoryPathsBlocked: true,
        crossProjectBlocked: true,
        unauthorizedToolsBlocked: true,
        workflowDigestWithheld: true,
        recordedAt: now().toISOString(),
      }, signer);
      const file = path.join(coldReadDir(cwd, charterHash), `${sha256Hex(receiptId)}.json`);
      const existing = maybeJson(file, 128 * 1024);
      if (existing) {
        if (existing.spawnToken !== record.spawnToken || existing.charterHash !== record.charterHash) {
          throw new Error('cold-read-isolation-receipt-conflict');
        }
        return existing;
      }
      atomicJson(file, record);
      return record;
    },

    /**
     * Record a host-signed dispatch task execution receipt when a worker task
     * settles in the host lifecycle. Never backfills observedModel from requestedModel.
     */
    recordDispatchTaskExecution(input) {
      assertNotTestMarked(input);
      const cwd = assertAbsolutePath(input.cwd, 'cwd');
      const charterHash = assertSha256(input.charterHash, 'charterHash');
      const planId = assertSafeId(input.planId, 'planId');
      const taskId = assertSafeId(input.taskId, 'taskId');
      const attempt = input.attempt ?? 0;
      if (!Number.isSafeInteger(attempt) || attempt < 0) throw new Error('invalid-dispatch-attempt');
      const identity = `${planId}:${taskId}:${input.settledAt ?? ''}${attempt ? `:attempt:${attempt}` : ''}`;
      const receiptId = assertSafeId(input.receiptId ?? `dispatch-${sha256Hex(identity).slice(0, 24)}`, 'receiptId');
      const executionStatus = input.executionStatus;
      if (!['completed', 'failed', 'blocked', 'timed_out'].includes(executionStatus)) {
        throw new Error('invalid-execution-status');
      }
      const requestedModel = typeof input.requestedModel === 'string' && input.requestedModel.trim()
        ? input.requestedModel.trim() : null;
      const observedProvider = typeof input.observedProvider === 'string' && input.observedProvider.trim()
        ? input.observedProvider.trim() : null;
      const observedModel = typeof input.observedModel === 'string' && input.observedModel.trim()
        ? input.observedModel.trim() : null;
      const routeMismatch = Boolean(input.routeMismatch === true || (
        requestedModel && observedModel && requestedModel.toLowerCase() !== observedModel.toLowerCase()
      ));
      const evidenceManifestDigest = typeof input.evidenceManifestDigest === 'string' && SHA256_RE.test(input.evidenceManifestDigest)
        ? input.evidenceManifestDigest : null;
      const record = signRecord({
        schema: DISPATCH_TASK_EXECUTION_SCHEMA,
        protocolVersion: '1',
        trustedWriter: 'research-host',
        receiptId,
        cwd,
        charterHash,
        adoptionId: typeof input.adoptionId === 'string' ? input.adoptionId : null,
        planId,
        taskId,
        attempt,
        sessionId: typeof input.sessionId === 'string' && SAFE_ID_RE.test(input.sessionId) ? input.sessionId : null,
        spawnToken: typeof input.spawnToken === 'string' && SAFE_ID_RE.test(input.spawnToken) ? input.spawnToken : null,
        role: typeof input.role === 'string' && input.role.trim() ? input.role.trim() : null,
        stage: typeof input.stage === 'string' && input.stage.trim() ? input.stage.trim() : null,
        executionStatus,
        requestedModel,
        observedProvider,
        observedModel,
        modelObservedByHost: Boolean(observedModel),
        routeMismatch,
        evidence: Array.isArray(input.evidence) ? input.evidence.map(String).slice(0, 32) : [],
        evidenceManifestDigest,
        error: typeof input.error === 'string' ? input.error : null,
        settledAt: typeof input.settledAt === 'string' ? input.settledAt : now().toISOString(),
        recordedAt: now().toISOString(),
      }, signer);
      const file = path.join(dispatchTaskDir(cwd, charterHash), `${sha256Hex(receiptId)}.json`);
      const existing = maybeJson(file, 256 * 1024);
      if (existing) {
        if ((existing.attempt ?? 0) !== attempt || existing.planId !== planId || existing.taskId !== taskId
            || existing.executionStatus !== record.executionStatus || existing.evidenceManifestDigest !== record.evidenceManifestDigest) {
          throw new Error('dispatch-task-execution-receipt-conflict');
        }
        return existing;
      }
      atomicJson(file, record);
      return record;
    },
  };
}
