import { mdiChevronDown, mdiChevronUp } from "@mdi/js";
import { Icon } from "@mdi/react";
import { useEffect, useRef, useState } from "react";
import { useThinkingBlockTranslation } from "../../hooks/useThinkingTranslation.js";
import { t as i18nT } from "../../lib/i18n/i18n.js";
import { ElapsedBadge } from "../session/ElapsedBadge.js";
import { MarkdownContent } from "../preview/MarkdownContent.js";
import "./execution-records.css";

interface Props {
  content: string;
  isStreaming?: boolean;
  defaultExpanded?: boolean;
  startedAt?: number;
  duration?: number;
  /**
   * True when this persisted block was streamed live in the current view.
   * Live blocks mount expanded and arm the auto-collapse timer; replayed
   * blocks (falsy) mount collapsed with no timer.
   * See change: reasoning-auto-collapse-timer.
   */
  streamedLive?: boolean;
  /**
   * Milliseconds to hold a live-streamed block open before auto-collapsing.
   * `0` (or absent) = never auto-collapse. Captured at mount; a mid-window
   * change does NOT restart the timer.
   * See change: reasoning-auto-collapse-timer.
   */
  autoCollapseMs?: number;
  /**
   * When true, a live-streamed block stays expanded for the whole active turn
   * (the `autoCollapseMs` timer is suppressed) and collapses on the turn-end
   * edge (`turnActive` true→false). When false, `autoCollapseMs` governs.
   * See change: keep-reasoning-open-until-turn-ends.
   */
  keepOpenUntilTurnEnds?: boolean;
  /**
   * True while the session turn is streaming. Only consulted when
   * `keepOpenUntilTurnEnds` is set. See change: keep-reasoning-open-until-turn-ends.
   */
  turnActive?: boolean;
  /**
   * Called when the user manually collapses the LIVE streaming block. Lets the
   * parent lift the collapse into session state so it survives the swap.
   * See change: reasoning-auto-collapse-timer.
   */
  onUserCollapse?: () => void;
  /**
   * When true, the body renders with NO vertical height cap and NO inner
   * vertical scrollbar, flowing down the transcript (keeps `overflow-x-auto`
   * for long lines). When false/absent, today's capped body. HEIGHT ONLY —
   * open/closed state stays owned by the collapse machinery above.
   * See change: render-inline-reasoning-and-custom-entries (D6).
   */
  inlineFlow?: boolean;
  /**
   * Reports the open/closed state of the LIVE streaming block, so the parent
   * can pace reasoning only while it is visible. See change: add-fluid-chat-motion.
   */
  onExpandedChange?: (expanded: boolean) => void;
}

function reasoningPreview(content: string): string {
  const line = content.match(/[^\s#*`].*/u)?.[0].replace(/[#*`]/g, "").trim() ?? "";
  const chars = Array.from(line);
  return chars.length > 42 ? chars.slice(0, 42).join("").trimEnd() + "…" : line;
}

export function ThinkingBlock({
  content,
  isStreaming,
  defaultExpanded = false,
  startedAt,
  duration,
  streamedLive,
  autoCollapseMs,
  keepOpenUntilTurnEnds,
  turnActive,
  onUserCollapse,
  inlineFlow,
  onExpandedChange,
}: Props) {
  // Replace completed reasoning sections directly with session translations when available.
  const displayedContent = useThinkingBlockTranslation(content);
  // Live blocks mount expanded (0 disables the TIMER, not the open state);
  // replayed blocks mount collapsed. The streaming block uses defaultExpanded.
  const [expanded, setExpanded] = useState(streamedLive ?? defaultExpanded);
  const preview = expanded ? "" : reasoningPreview(displayedContent);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const touchedRef = useRef(false);
  // Per-block latch for the turn-scoped hold: set once this block collapses on
  // its OWN turn-end edge. `turnActive` is session-wide in ChatView, so without
  // this latch a later turn (turnActive false→true again) would reopen every
  // untouched historical block. Once latched, the hold never reopens the block.
  // See change: collapse-tool-calls-across-narration.
  const turnEndedRef = useRef(false);
  // autoCollapseMs captured at mount — deliberately NOT an effect dep, so a
  // mid-window pref change never restarts an in-flight timer (W1).
  const msRef = useRef(autoCollapseMs ?? 0);

  // Effect 1 — per-block ms auto-collapse timer + demotion (original behavior).
  // Governs ONLY when the turn-scoped hold is OFF. `turnActive` is deliberately
  // NOT a dep here: when keepOpenUntilTurnEnds is false, a turn-end status
  // change must not clear+re-arm an in-flight timer (that would reset the
  // collapse countdown to fire relative to turn-end instead of when the block
  // finished). See change: keep-reasoning-open-until-turn-ends.
  useEffect(() => {
    // The live streaming block is user-controlled only: no timer, no demotion.
    // Auto-collapse applies solely to the persisted role="thinking" block.
    if (isStreaming) return;
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    // User owns the block after any manual toggle — never auto-touch.
    if (touchedRef.current) return;
    // Demotion (C2): a block that was live but is now replay (reconnect
    // re-replay) collapses instead of hanging open forever.
    if (!streamedLive) {
      setExpanded(false);
      return;
    }
    // Turn-scoped hold governs instead; ms timer suppressed (effect 2 owns it).
    if (keepOpenUntilTurnEnds) return;
    if (msRef.current > 0) {
      timerRef.current = setTimeout(() => {
        if (!touchedRef.current) setExpanded(false);
      }, msRef.current);
    }
    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [streamedLive, isStreaming, keepOpenUntilTurnEnds]);

  // Effect 2 — turn-scoped hold. Active ONLY when keepOpenUntilTurnEnds. Keeps a
  // live block expanded while turnActive, collapses on the true→false edge.
  // Demotion (!streamedLive) and the manual-toggle freeze are handled by
  // effect 1 / touchedRef. See change: keep-reasoning-open-until-turn-ends.
  useEffect(() => {
    if (!keepOpenUntilTurnEnds) return;
    if (isStreaming) return;
    if (touchedRef.current) return;
    if (!streamedLive) return;
    // Latched: this block already handled its own turn-end collapse; a later
    // session-wide turn must not reopen it.
    if (turnEndedRef.current) return;
    if (turnActive) {
      setExpanded(true);
    } else {
      turnEndedRef.current = true;
      setExpanded(false);
    }
  }, [keepOpenUntilTurnEnds, turnActive, streamedLive, isStreaming]);

  useEffect(() => {
    if (isStreaming) onExpandedChange?.(expanded);
  }, [expanded, isStreaming, onExpandedChange]);

  const onToggle = () => {
    touchedRef.current = true;
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setExpanded((v) => {
      const nextExpanded = !v;
      if (!nextExpanded) onUserCollapse?.();
      return nextExpanded;
    });
  };

  return (
    <div className="min-w-0 py-1" data-testid="reasoning-block">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        className="chat-editorial-pill rounded-full"
      >
        <span aria-hidden="true" className="text-[var(--accent-primary)]">✦</span>
        <span className="truncate">
          {i18nT("session.reasoning", undefined, "Reasoning")}
          {isStreaming && <span className="ml-1 motion-safe:animate-pulse">…</span>}
        </span>
        {preview && <span className="truncate text-[var(--text-tertiary)]">{preview}</span>}
        {(startedAt != null || duration != null) && <span aria-hidden="true">·</span>}
        <ElapsedBadge startedAt={startedAt} duration={duration} />
        <span className="shrink-0 text-[var(--text-muted)] inline-flex">
          <Icon path={expanded ? mdiChevronUp : mdiChevronDown} size={0.6} />
        </span>
      </button>
      {expanded && (
        <div
          data-testid="reasoning-body"
          className={`chat-editorial-reasoning mt-2 p-3 rounded-xl bg-[var(--bg-secondary)] border border-[var(--border-primary)] text-[12.5px] leading-[1.7] text-[var(--text-secondary)] overflow-x-auto ${inlineFlow ? "" : "max-h-[400px] overflow-y-auto"}`}
        >
          <MarkdownContent content={displayedContent} />
          {isStreaming && (
            <span aria-hidden="true" className="inline-block w-0.5 h-3 bg-[var(--accent-primary)] motion-safe:animate-pulse ml-0.5" />
          )}
        </div>
      )}
    </div>
  );
}
