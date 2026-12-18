export const THINKING_TRANSLATION_CHANNEL = "thinking-translator:snapshot";
export const THINKING_TRANSLATION_TTL_MS = 30_000;
export const THINKING_TRANSLATION_MAX_CHARS = 24_000;
export const THINKING_TRANSLATION_MIN_INTERVAL_MS = 200;

export interface ThinkingTranslationBlock {
  messageId: string;
  blockId: string;
  original: string;
  translation: string;
}

export interface TranslationFrameIdentity {
  type: "thinking_translation";
  sessionId: string;
  runtimeId: string;
  generation: number;
  sequence: number;
  turnId: string;
  expiresAt: number;
}

export type ThinkingTranslationFrame = TranslationFrameIdentity & (
  | { kind: "snapshot"; blocks: ThinkingTranslationBlock[] }
  | { kind: "clear" }
  | { kind: "status"; state: "disabled" | "ready" | "blocked" }
);

export interface TranslationModelRef { provider: string; id: string }
export interface TranslationOwner { iss: string; sub: string }
export interface TranslationAuthorization {
  version: 1;
  sessionId: string;
  enabled: boolean;
  model: TranslationModelRef;
  modelFingerprint: string;
  contentTypes: ["thinking"];
  targetLanguage: "Simplified Chinese";
  acceptedAt: string;
  owner: TranslationOwner;
  revision?: string;
}

const boundedId = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 300 && !/[\x00-\x1f]/.test(v);

export function isThinkingTranslationFrame(value: unknown): value is ThinkingTranslationFrame {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  if (v.type !== "thinking_translation" || !boundedId(v.sessionId) || !boundedId(v.runtimeId) || !boundedId(v.turnId)) return false;
  if (!Number.isSafeInteger(v.generation) || (v.generation as number) < 0 || !Number.isSafeInteger(v.sequence) || (v.sequence as number) < 0 || typeof v.expiresAt !== "number" || !Number.isFinite(v.expiresAt)) return false;
  const allowed = new Set(["type", "kind", "sessionId", "runtimeId", "generation", "sequence", "turnId", "expiresAt", ...(v.kind === "snapshot" ? ["blocks"] : v.kind === "status" ? ["state"] : [])]);
  if (Object.entries(v).some(([key, item]) => item !== undefined && !allowed.has(key))) return false;
  if (v.kind === "clear") return true;
  if (v.kind === "status") return v.state === "disabled" || v.state === "ready" || v.state === "blocked";
  if (v.kind !== "snapshot" || !Array.isArray(v.blocks) || v.blocks.length === 0 || v.blocks.length > 32) return false;
  let chars = 0;
  return v.blocks.every((b: unknown) => {
    if (!b || typeof b !== "object") return false;
    const block = b as Record<string, unknown>;
    if (Object.keys(block).some((key) => !["messageId", "blockId", "original", "translation"].includes(key))) return false;
    if (!boundedId(block.messageId) || !boundedId(block.blockId) || typeof block.original !== "string" || typeof block.translation !== "string") return false;
    chars += block.original.length + block.translation.length;
    return chars <= THINKING_TRANSLATION_MAX_CHARS;
  });
}

export const DEFAULT_TRANSLATION_ENABLED = true;

export const DEFAULT_TRANSLATION_MODEL: TranslationModelRef = {
  provider: "cliproxy",
  id: "OC-deepseek-v4.1-flash[1m]",
};

export interface TranslationRevocation {
  version: 1;
  sessionId: string;
  enabled: false;
  acceptedAt: string;
  owner: TranslationOwner;
  model?: TranslationModelRef;
  modelFingerprint?: string;
}

export type TranslationPolicy =
  | { kind: "absent" }
  | { kind: "revoked"; revocation: TranslationRevocation; revision: string }
  | { kind: "grant"; grant: TranslationAuthorization; revision: string }
  | { kind: "invalid" };

export const THINKING_SECTION_TITLE_MAX_LENGTH = 40;

export function normalizeThinkingSectionKey(text: string): string {
  return text.replace(/\r\n/g, "\n").trim();
}

export function isShortThinkingTitleParagraph(paragraph: string, maxTitleLength = THINKING_SECTION_TITLE_MAX_LENGTH): boolean {
  if (!paragraph || paragraph.includes("\n")) return false;
  return Array.from(paragraph.trim()).length <= maxTitleLength;
}

/**
 * Split a thinking block by blank lines, pairing any short title line with its following paragraph.
 * Shared between thinking-translator and Dashboard so inline replacement aligns 1-to-1.
 */
export function splitThinkingSections(text: string, maxTitleLength = THINKING_SECTION_TITLE_MAX_LENGTH): string[] {
  const normalized = normalizeThinkingSectionKey(text);
  if (!normalized) return [];
  const paragraphs = normalized.split(/\n\s*\n/).map((paragraph) => paragraph.trim()).filter(Boolean);
  if (paragraphs.length === 0) return [];

  const sections: string[] = [];
  for (let index = 0; index < paragraphs.length; index++) {
    const paragraph = paragraphs[index] ?? "";
    const nextParagraph = paragraphs[index + 1];
    if (isShortThinkingTitleParagraph(paragraph, maxTitleLength) && nextParagraph) {
      sections.push(`${paragraph}\n\n${nextParagraph}`);
      index++;
      continue;
    }
    sections.push(paragraph);
  }
  return sections;
}

function lookupSectionTranslation(section: string, translations: ReadonlyMap<string, string>): string | undefined {
  return translations.get(section) ?? (section.length > 6000 ? translations.get(section.slice(0, 6000).trim()) : undefined);
}

/** Replace full or completed thinking sections using an in-memory original -> translation map. */
export function replaceThinkingWithTranslations(
  text: string,
  translations: ReadonlyMap<string, string>,
  maxTitleLength = THINKING_SECTION_TITLE_MAX_LENGTH,
): string {
  if (!text || translations.size === 0) return text;
  const normalized = normalizeThinkingSectionKey(text);
  if (!normalized) return text;
  const wholeMatch = lookupSectionTranslation(normalized, translations);
  if (wholeMatch) return wholeMatch;

  const sections = splitThinkingSections(normalized, maxTitleLength);
  if (sections.length === 0) return text;
  let replaced = false;
  const nextSections = sections.map((section) => {
    const translated = lookupSectionTranslation(section, translations);
    if (translated) {
      replaced = true;
      return translated;
    }
    return section;
  });
  return replaced ? nextSections.join("\n\n") : text;
}
