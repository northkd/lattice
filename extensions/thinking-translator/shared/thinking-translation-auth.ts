import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { TranslationAuthorization, TranslationModelRef, TranslationOwner, TranslationPolicy, TranslationRevocation } from "./thinking-translation.js";

const MAX_AUTHORIZATION_BYTES = 16_384;
export const LOCAL_TRANSLATION_OWNER = { iss: "urn:pi-dashboard:local-operator", sub: "local-operator" } as const;

export function translationAgentDir(): string {
  return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

export function authorizationPath(sessionId: string, agentDir = translationAgentDir()): string {
  const id = createHash("sha256").update(sessionId).digest("hex");
  return join(agentDir, "thinking-translator-authorizations", `${id}.json`);
}

/** Bind the physical request target without retaining credentials in an authorization. */
export function translationModelFingerprint(model: { provider: string; id: string; baseUrl?: unknown; api?: unknown; headers?: unknown }): string {
  const headers = model.headers && typeof model.headers === "object"
    ? Object.entries(model.headers as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))
    : [];
  return createHash("sha256").update(JSON.stringify([model.provider, model.id, model.baseUrl ?? "", model.api ?? "", headers])).digest("hex");
}

function privateOwnedStat(stat: Stats): boolean {
  return (stat.mode & 0o077) === 0 && (typeof process.getuid !== "function" || stat.uid === process.getuid());
}

function trustedDirectory(agentDir: string, create: boolean): string {
  const dir = join(agentDir, "thinking-translator-authorizations");
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || !privateOwnedStat(stat)) throw new Error("translation authorization directory is not private");
  return dir;
}

function validOwner(owner: unknown): owner is TranslationOwner {
  const o = owner as TranslationOwner | undefined;
  return !!o && typeof o.iss === "string" && o.iss.length > 0 && o.iss.length <= 500
    && typeof o.sub === "string" && o.sub.length > 0 && o.sub.length <= 500;
}

function validModelRef(model: unknown): model is TranslationModelRef {
  const m = model as TranslationModelRef | undefined;
  return !!m && typeof m.provider === "string" && m.provider.length > 0 && m.provider.length <= 200
    && !m.provider.includes("/") && !m.provider.startsWith("@")
    && typeof m.id === "string" && m.id.length > 0 && m.id.length <= 400 && !m.id.startsWith("@");
}

function validGrant(v: unknown, sessionId: string): v is TranslationAuthorization {
  if (!v || typeof v !== "object") return false;
  const a = v as TranslationAuthorization;
  return a.version === 1 && a.sessionId === sessionId && typeof a.enabled === "boolean"
    && validModelRef(a.model)
    && /^[a-f0-9]{64}$/.test(a.modelFingerprint) && a.targetLanguage === "Simplified Chinese"
    && Array.isArray(a.contentTypes) && a.contentTypes.length === 1 && a.contentTypes[0] === "thinking"
    && typeof a.acceptedAt === "string" && Number.isFinite(Date.parse(a.acceptedAt))
    && validOwner(a.owner);
}

function validRevocation(v: unknown, sessionId: string): v is TranslationRevocation {
  if (!v || typeof v !== "object") return false;
  const r = v as TranslationRevocation;
  return r.version === 1 && r.sessionId === sessionId && r.enabled === false
    && typeof r.acceptedAt === "string" && Number.isFinite(Date.parse(r.acceptedAt))
    && validOwner(r.owner)
    && (r.model === undefined || validModelRef(r.model))
    && (r.modelFingerprint === undefined || /^[a-f0-9]{64}$/.test(r.modelFingerprint));
}

function readAuthorizationRaw(
  sessionId: string,
  agentDir: string,
): { status: "missing" } | { status: "invalid" } | { status: "ok"; text: string } {
  if (!sessionId) return { status: "invalid" };
  let fd: number | undefined;
  try {
    try {
      trustedDirectory(agentDir, false);
    } catch (error) {
      return (error as NodeJS.ErrnoException)?.code === "ENOENT" ? { status: "missing" } : { status: "invalid" };
    }
    try {
      fd = openSync(authorizationPath(sessionId, agentDir), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      return (error as NodeJS.ErrnoException)?.code === "ENOENT" ? { status: "missing" } : { status: "invalid" };
    }
    const stat = fstatSync(fd);
    if (!stat.isFile() || !privateOwnedStat(stat) || stat.size > MAX_AUTHORIZATION_BYTES) return { status: "invalid" };
    const text = readFileSync(fd, "utf8");
    return Buffer.byteLength(text) <= MAX_AUTHORIZATION_BYTES ? { status: "ok", text } : { status: "invalid" };
  } catch {
    return { status: "invalid" };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function readAuthorizationText(sessionId: string, agentDir: string): string | null {
  const raw = readAuthorizationRaw(sessionId, agentDir);
  return raw.status === "ok" ? raw.text : null;
}

export function readTranslationAuthorization(sessionId: string, agentDir = translationAgentDir()): TranslationAuthorization | null {
  try {
    const text = readAuthorizationText(sessionId, agentDir);
    const value: unknown = text === null ? null : JSON.parse(text);
    return validGrant(value, sessionId) ? value : null;
  } catch { return null; }
}

export function readTranslationPolicy(sessionId: string, agentDir = translationAgentDir()): TranslationPolicy {
  const raw = readAuthorizationRaw(sessionId, agentDir);
  if (raw.status === "missing") return { kind: "absent" };
  if (raw.status === "invalid") return { kind: "invalid" };
  try {
    const value: unknown = JSON.parse(raw.text);
    const revision = createHash("sha256").update(raw.text).digest("hex");
    if (validGrant(value, sessionId)) {
      return value.enabled
        ? { kind: "grant", grant: value, revision }
        : { kind: "revoked", revocation: { ...value, enabled: false }, revision };
    }
    if (validRevocation(value, sessionId)) {
      return { kind: "revoked", revocation: value, revision };
    }
    return { kind: "invalid" };
  } catch {
    return { kind: "invalid" };
  }
}

/** Includes revocation tombstones, so absence cannot revive an earlier pending enable. */
export function readTranslationRevision(sessionId: string, agentDir = translationAgentDir()): string | null {
  const text = readAuthorizationText(sessionId, agentDir);
  return text === null ? null : createHash("sha256").update(text).digest("hex");
}

function writeAuthorizationRecord(record: object & { sessionId: string }, agentDir: string, expectedRevision?: string | null): void {
  trustedDirectory(agentDir, true);
  const file = authorizationPath(record.sessionId, agentDir);
  const lock = `${file}.lock`;
  mkdirSync(lock, { mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    if (expectedRevision !== undefined && readTranslationRevision(record.sessionId, agentDir) !== expectedRevision) {
      throw Object.assign(new Error("translation authorization changed"), { code: "translation-authorization-conflict" });
    }
    try {
      const prior = lstatSync(file);
      if (!prior.isFile() || prior.isSymbolicLink() || !privateOwnedStat(prior)) throw new Error("translation authorization target is not private");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    writeFileSync(temp, JSON.stringify({ ...record, revision: randomUUID() }) + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
    renameSync(temp, file);
  } finally {
    try { unlinkSync(temp); } catch { /* Renamed successfully or never created. */ }
    rmdirSync(lock);
  }
}

export function writeTranslationAuthorization(grant: TranslationAuthorization, agentDir = translationAgentDir(), expectedRevision?: string | null): void {
  if (!validGrant(grant, grant.sessionId)) throw new Error("invalid translation authorization");
  writeAuthorizationRecord(grant, agentDir, expectedRevision);
}

export function writeTranslationRevocation(sessionId: string, owner: TranslationOwner, agentDir = translationAgentDir()): void {
  const prior = readTranslationAuthorization(sessionId, agentDir);
  const revocation = { ...(prior ?? { version: 1, acceptedAt: new Date().toISOString() }), sessionId, owner, enabled: false };
  writeAuthorizationRecord(revocation, agentDir);
}
