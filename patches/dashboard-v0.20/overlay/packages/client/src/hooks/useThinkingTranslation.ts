import {
  isThinkingTranslationFrame,
  normalizeThinkingSectionKey,
  replaceThinkingWithTranslations,
  THINKING_TRANSLATION_TTL_MS,
  type ThinkingTranslationFrame,
} from "@blackbelt-technology/pi-dashboard-shared/thinking-translation.js";
import { createContext, createElement, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";

type Snapshot = Extract<ThinkingTranslationFrame, { kind: "snapshot" }>;
type Cursor = { runtimeId: string; generation: number; sequence: number };

const MAX_TRANSLATED_SESSIONS = 16;
const MAX_TRANSLATED_SECTIONS_PER_SESSION = 500;

function touchBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  if (map.has(key)) map.delete(key);
  else if (map.size >= limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

const ThinkingTranslationContext = createContext<(content: string) => string>((content) => content);

/**
 * In-memory per-session translation overlay for inline <ThinkingBlock> replacement.
 * Retains translations for the lifetime of the open browser tab (never persisted to
 * storage or chat reducers; clears only if the user explicitly disables translation).
 */
export function ThinkingTranslationProvider({
  sessionId,
  ws,
  connected,
  children,
}: {
  sessionId?: string;
  ws: WebSocket | null;
  connected: boolean;
  children: ReactNode;
}) {
  const sessionsRef = useRef<Map<string, Map<string, string>>>(new Map());
  const disabledSessionsRef = useRef<Set<string>>(new Set());
  const activeSessionIdRef = useRef(sessionId);
  activeSessionIdRef.current = sessionId;
  const [version, setVersion] = useState(0);

  useEffect(() => {
    if (!ws || !connected) return;
    let active = true;
    const cursors = new Map<string, Cursor>();

    const onMessage = (event: MessageEvent) => {
      if (!active) return;
      try {
        const frame: unknown = JSON.parse(String(event.data));
        if (!isThinkingTranslationFrame(frame)) return;
        const previous = cursors.get(frame.sessionId);
        if (
          previous?.runtimeId === frame.runtimeId &&
          (frame.generation < previous.generation ||
            (frame.generation === previous.generation && frame.sequence <= previous.sequence))
        ) {
          return;
        }
        cursors.set(frame.sessionId, {
          runtimeId: frame.runtimeId,
          generation: frame.generation,
          sequence: frame.sequence,
        });

        if (frame.kind === "clear") return;

        if (frame.kind === "status") {
          let changed = false;
          if (frame.state === "disabled") {
            if (!disabledSessionsRef.current.has(frame.sessionId)) {
              disabledSessionsRef.current.add(frame.sessionId);
              changed = true;
            }
            if (sessionsRef.current.delete(frame.sessionId)) changed = true;
          } else if (disabledSessionsRef.current.delete(frame.sessionId)) {
            changed = true;
          }
          if (changed && frame.sessionId === activeSessionIdRef.current) setVersion((v) => v + 1);
          return;
        }

        let changed = disabledSessionsRef.current.delete(frame.sessionId);
        let sessionMap = sessionsRef.current.get(frame.sessionId);
        if (!sessionMap) {
          sessionMap = new Map();
        }
        touchBoundedMap(sessionsRef.current, frame.sessionId, sessionMap, MAX_TRANSLATED_SESSIONS);

        for (const block of frame.blocks) {
          if (!block.translation.trim()) continue;
          const key = normalizeThinkingSectionKey(block.original);
          if (!key) continue;
          if (sessionMap.get(key) !== block.translation) {
            touchBoundedMap(sessionMap, key, block.translation, MAX_TRANSLATED_SECTIONS_PER_SESSION);
            changed = true;
          }
        }
        if (changed && frame.sessionId === activeSessionIdRef.current) setVersion((v) => v + 1);
      } catch {
        /* Malformed display frames never affect the original chat. */
      }
    };

    const onClose = () => {
      cursors.clear();
    };

    ws.addEventListener("message", onMessage);
    ws.addEventListener("close", onClose);
    return () => {
      active = false;
      ws.removeEventListener("message", onMessage);
      ws.removeEventListener("close", onClose);
    };
  }, [ws, connected]);

  const translate = useCallback(
    (content: string) => {
      if (!sessionId || disabledSessionsRef.current.has(sessionId)) return content;
      const map = sessionsRef.current.get(sessionId);
      if (!map || map.size === 0) return content;
      return replaceThinkingWithTranslations(content, map);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sessionId, version],
  );

  return createElement(ThinkingTranslationContext.Provider, { value: translate }, children);
}

/** Resolve inline translated content for the current <ThinkingBlock>, or identity outside the provider. */
export function useThinkingBlockTranslation(content: string): string {
  const translate = useContext(ThinkingTranslationContext);
  return translate(content);
}

/** Display memory only; never feed this value to chat reducers, storage or outgoing messages. */
export function useThinkingTranslation(sessionId: string | undefined, ws: WebSocket | null, connected: boolean) {
  const [snapshotState, setSnapshotState] = useState<{ frame: Snapshot; ws: WebSocket } | null>(null);
  const [blockedScope, setBlockedScope] = useState<{ sessionId: string; ws: WebSocket } | null>(null);
  useEffect(() => {
    setSnapshotState(null);
    setBlockedScope(null);
    if (!sessionId || !ws || !connected) return;
    let active = true;
    let cursor: Cursor | null = null;
    let expiry: ReturnType<typeof setTimeout> | undefined;
    const clear = () => { clearTimeout(expiry); setSnapshotState(null); };
    const onMessage = (event: MessageEvent) => {
      if (!active) return;
      try {
        const frame: unknown = JSON.parse(String(event.data));
        if (!isThinkingTranslationFrame(frame) || frame.sessionId !== sessionId) return;
        if (cursor?.runtimeId === frame.runtimeId && (frame.generation < cursor.generation || (frame.generation === cursor.generation && frame.sequence <= cursor.sequence))) return;
        cursor = { runtimeId: frame.runtimeId, generation: frame.generation, sequence: frame.sequence };
        if (frame.kind === "clear") { clear(); return; }
        if (frame.kind === "status") {
          setBlockedScope(frame.state === "blocked" ? { sessionId, ws } : null);
          if (frame.state !== "ready") clear();
          return;
        }
        const remaining = frame.expiresAt - Date.now();
        if (remaining <= 0 || remaining > THINKING_TRANSLATION_TTL_MS + 1000) { clear(); return; }
        clearTimeout(expiry);
        setBlockedScope(null);
        setSnapshotState({ frame, ws });
        expiry = setTimeout(clear, Math.min(remaining, THINKING_TRANSLATION_TTL_MS));
      } catch { /* Malformed display frames never affect the original chat. */ }
    };
    const onClose = () => { active = false; clear(); setBlockedScope(null); };
    const onVisibility = () => setSnapshotState((value) => value && value.frame.expiresAt > Date.now() ? value : null);
    ws.addEventListener("message", onMessage);
    ws.addEventListener("close", onClose);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      active = false;
      clearTimeout(expiry);
      ws.removeEventListener("message", onMessage);
      ws.removeEventListener("close", onClose);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [sessionId, ws, connected]);
  const snapshot = snapshotState && snapshotState.ws === ws ? snapshotState.frame : null;
  return { snapshot: connected && snapshot && snapshot.sessionId === sessionId && snapshot.expiresAt > Date.now() ? snapshot : null, blocked: connected && blockedScope?.sessionId === sessionId && blockedScope?.ws === ws };
}
