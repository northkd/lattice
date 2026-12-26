import type { CommandInfo, DashboardSession, ImageContent, OpenSpecChange } from "@blackbelt-technology/pi-dashboard-shared/types.js";
import { mdiArrowLeft, mdiDockLeft, mdiFileCompare, mdiPlayCircleOutline, mdiSourceFork, mdiViewGridOutline, mdiWeatherNight, mdiWeatherSunny } from "@mdi/js";
import { Icon } from "@mdi/react";
import type React from "react";
import { useEffect, useRef, useState } from "react";
import { useMobile } from "../../hooks/useMobile.js";
import type { SessionState } from "../../lib/chat/event-reducer.js";
import { t as i18nT } from "../../lib/i18n/i18n.js";
import { getSessionDisplayName } from "../../lib/session/session-display-name.js";
import { isAcpSession, isRemoteOrigin } from "../../lib/session/session-origin-view.js";
import { YoloSessionBar } from "../access-grant/YoloSessionPill.js";
import { useOptionalSessionDiff } from "../diff/SessionDiffContext.js";
import { FooterSegmentSlot } from "../extension-ui/FooterSegmentSlot.js";
import { InlineRenameInput } from "../primitives/InlineRenameInput.js";
import { useOptionalThemeContext } from "../settings/ThemeProvider.js";
// FlowLaunchDialog removed: flow launching is owned entirely by
// flows-plugin's command-route claims (/flows, /flows:new, etc.) and
// SessionFlowActionsClaim. See change: pluginize-flows-via-registry.
import { MobileActionMenu } from "../shell/MobileActionMenu.js";
import { LayoutModeSwitch } from "../split/LayoutModeSwitch.js";
import { useOptionalSplitWorkspace } from "../split/SplitWorkspaceContext.js";
import { WorkspaceBillingControls, WorkspaceNavigation } from "../split/WorkspaceNavigation.js";
import { TagChip } from "../tags/TagChip.js";
import { TagEditor } from "../tags/TagEditor.js";
import type { ContextBreakdownMessage } from "@blackbelt-technology/pi-dashboard-shared/protocol.js";
import { ContextRingButton } from "./ContextRing.js";
import type { ContextUsageValue } from "./ring-math.js";
import { CountBadges } from "./CountBadges.js";
import { PiBelowFloorWarning } from "./PiBelowFloorWarning.js";
import { SessionClock } from "./SessionClock.js";
import { SessionTitleMenu } from "./SessionTitleMenu.js";
import { VaultBindingsChip } from "./VaultBindingsChip.js";

interface Props {
  /** Task navigation owns the layout controls in this shell; render WorkspaceNavigation instead. */
  hideLayoutSwitch?: boolean;
  session?: DashboardSession;
  state: SessionState;
  onRename?: (sessionId: string, name: string) => void;
  showBack?: boolean;
  onBack?: () => void;
  commands?: CommandInfo[];

  onSendPrompt?: (text: string, images?: ImageContent[]) => void;
  hasFileChanges?: boolean;
  onOpenDiffView?: () => void;
  /** Reload the transcript (title-menu item "Reload transcript"). */
  onRefresh?: () => void;
  /** Extension UI System (Phase 1): callback to open the modules picker. */
  onOpenExtensionModulePicker?: () => void;
  /** Resume / Fork the displayed session. Renders a green Resume + blue Fork
   *  pill pair in the desktop toolbar when session.status === "ended" AND
   *  session.sessionFile is set. Mobile path uses mobileActions.onResume.
   *  See change: resume-button-in-session-header. */
  onResume?: (mode: "continue" | "fork") => void;
  /** Union of all tags in use across sessions, for TagEditor autocomplete.
   *  See change: add-session-tags. */
  allTags?: string[];
  /** Replace the session's full user-tag list. When set, the desktop header
   *  renders the editable tag strip. See change: add-session-tags. */
  onSetTags?: (tags: string[]) => void;
  /** Reveal this session's card in the sidebar (expand fold-ancestors +
   *  scroll + flash). Desktop-only; when omitted the Reveal button and menu
   *  item do not render. See changes: add-seek-to-session-card,
   *  reorganize-session-header. */
  onSeekToCard?: () => void;
  /** Context-window usage for the header ring. Falls back to `state.contextUsage`. */
  contextUsage?: ContextUsageValue;
  /** Effective `contextUsageBar` preference (override ?? global ?? true). Gates the ring. */
  showContextRing?: boolean;
  /** Renders the chat View menu. The header mounts it immediately after the
   *  layout switch; `iconOnly` is the mobile 44 px trigger. The caller owns the
   *  lazy import + Suspense. See change: reorganize-session-header. */
  renderViewMenu?: (opts: { iconOnly: boolean }) => React.ReactNode;
  /** Mobile action menu props (only used on mobile) */
  mobileActions?: {
    openspecChanges?: OpenSpecChange[];
    onArchive?: () => void;
    onResume?: (mode: "continue" | "fork") => void;
    onShutdown?: () => void;
    onAttachProposal?: (changeName: string) => void;
    onDetachProposal?: () => void;
    onSendPrompt?: (text: string, images?: ImageContent[]) => void;
    onReadArtifact?: (changeName: string, artifactId: string) => void;
    onRefresh?: () => void;
  };
}

/** Mobile header: one 48 px row — back, title, ring, layout menu, View, ⋯. */
function MobileHeader({ session, showBack, onBack, isRenaming, onConfirmRename, onCancelRename, canRename, onStartRename, mobileActions, contextUsage, showContextRing, cost, breakdown, renderViewMenu, hideLayoutSwitch }: {
  session: DashboardSession;
  showBack?: boolean;
  onBack?: () => void;
  isRenaming: boolean;
  onConfirmRename: (name: string) => void;
  onCancelRename: () => void;
  canRename: boolean;
  onStartRename: () => void;
  mobileActions?: SessionHeaderMobileActions;
  contextUsage?: ContextUsageValue;
  showContextRing: boolean;
  cost: number;
  breakdown?: ContextBreakdownMessage;
  renderViewMenu?: Props["renderViewMenu"];
  hideLayoutSwitch?: boolean;
}) {
  return (
    <div className="px-1 border-b border-[var(--border-primary)] flex flex-col text-sm">
      <div className="flex items-center min-h-12" data-testid="mobile-header-row">
        {showBack && onBack && (
          <button
            type="button"
            onClick={onBack}
            className="p-2 min-w-[44px] min-h-[44px] flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-secondary)]"
            title={i18nT("common.goBack", undefined, "Go back")}
            data-testid="back-button"
          >
            <Icon path={mdiArrowLeft} size={0.7} />
          </button>
        )}
        {isRenaming ? (
          <InlineRenameInput
            currentName={getSessionDisplayName(session)}
            onConfirm={onConfirmRename}
            onCancel={onCancelRename}
            className="text-base font-semibold flex-1 min-w-0"
          />
        ) : (
          <span className="px-1 text-base font-semibold truncate flex-1 min-w-0" title={getSessionDisplayName(session)} data-testid="mobile-header-title">
            {getSessionDisplayName(session)}
          </span>
        )}
        {showContextRing && <ContextRingButton key={session.id} usage={contextUsage} cost={cost} breakdown={breakdown} />}
        {/* Layout-mode menu (Chat / Split / Editor; no-op without a split provider). */}
        {!hideLayoutSwitch && <LayoutModeSwitch variant="menu" />}
        {renderViewMenu?.({ iconOnly: true })}
        {mobileActions && (
          <MobileActionMenu
            session={session}
            openspecChanges={mobileActions.openspecChanges}
            onRename={canRename ? onStartRename : undefined}
            onArchive={mobileActions.onArchive}
            onResume={mobileActions.onResume}
            onShutdown={mobileActions.onShutdown}
            onAttachProposal={mobileActions.onAttachProposal}
            onDetachProposal={mobileActions.onDetachProposal}
            onSendPrompt={mobileActions.onSendPrompt}
            onReadArtifact={mobileActions.onReadArtifact}
            onRefresh={mobileActions.onRefresh}
          />
        )}
      </div>
      {/* See change: update-pi-core-1-0-adopt-apis. */}
      {session.piBelowFloor ? (
        <div className="py-0.5">
          <PiBelowFloorWarning session={session} />
        </div>
      ) : null}
      <VaultBindingsChip sessionId={session.id} />
    </div>
  );
}

/** Type for mobile action props to keep interface clean */
type SessionHeaderMobileActions = NonNullable<Props["mobileActions"]>;

const META_PILL = "whitespace-nowrap shrink-0 rounded-full border border-[var(--border-primary)] bg-[var(--bg-secondary)] px-2 py-0.5 text-[11px] tabular-nums text-[var(--text-tertiary)]";

export function SessionHeader({ hideLayoutSwitch = false, session, state, onRename, showBack, onBack, mobileActions, hasFileChanges, onOpenDiffView, onRefresh, onOpenExtensionModulePicker, onResume, allTags, onSetTags, onSeekToCard, contextUsage, showContextRing = true, renderViewMenu }: Props) {
  const [isRenaming, setIsRenaming] = useState(false);
  const [tagEditSignal, setTagEditSignal] = useState(0);
  const titleButtonRef = useRef<HTMLButtonElement>(null);
  const restoreFocusRef = useRef(false);
  const wasRenamingRef = useRef(false);
  const isMobile = useMobile();
  const theme = useOptionalThemeContext();
  // Flow launcher button + dialogs removed: flow management is owned by
  // flows-plugin's command-route claims and SessionFlowActionsClaim.
  // See change: pluginize-flows-via-registry.

  // After rename ends via Enter/Escape (not a blur to another control), focus
  // returns to the title button.
  useEffect(() => {
    if (wasRenamingRef.current && !isRenaming && restoreFocusRef.current) {
      titleButtonRef.current?.focus();
    }
    restoreFocusRef.current = false;
    wasRenamingRef.current = isRenaming;
  }, [isRenaming]);

  if (!session) {
    return (
      <div className="px-4 py-2 border-b border-[var(--border-primary)] text-sm text-[var(--text-tertiary)]">
        {i18nT("session.noSessionSelected", undefined, "No session selected")}
      </div>
    );
  }

  const canRename = session.status !== "ended" && onRename;
  const usage = contextUsage ?? state.contextUsage;

  function endRename() {
    // Enter / Escape leave the input focused; a blur to another control does not.
    restoreFocusRef.current = document.activeElement?.tagName === "INPUT";
    setIsRenaming(false);
  }

  function handleConfirmRename(name: string) {
    endRename();
    if (onRename && session) {
      onRename(session.id, name);
    }
  }

  // Mobile: one 48 px row.
  if (isMobile) {
    return (
      <MobileHeader
        session={session}
        showBack={showBack}
        onBack={onBack}
        isRenaming={isRenaming}
        onConfirmRename={handleConfirmRename}
        onCancelRename={endRename}
        canRename={!!canRename}
        onStartRename={() => setIsRenaming(true)}
        mobileActions={mobileActions}
        contextUsage={usage}
        showContextRing={showContextRing}
        cost={state.cost}
        breakdown={state.contextBreakdown}
        renderViewMenu={renderViewMenu}
        hideLayoutSwitch={hideLayoutSwitch}
      />
    );
  }

  // Resume / Fork affordance gate: only render when the session is dead-but-resumable
  // AND a parent callback was supplied. See change: resume-button-in-session-header.
  // Remote-origin sessions have their files on ANOTHER host — the server
  // refuses resume/fork with HTTP 409, so the affordance is not offered.
  // See change: add-pi-gateway-transport-identity.
  const isEnded = session.status === "ended" && Boolean(session.sessionFile) && Boolean(onResume) && !isRemoteOrigin(session) && !isAcpSession(session);

  function onHeaderKeyDown(e: React.KeyboardEvent) {
    if (e.key !== "F2" || !canRename || isRenaming) return;
    if ((e.target as HTMLElement).closest("input, textarea, select, [contenteditable='true']")) return;
    e.preventDefault();
    setIsRenaming(true);
  }

  const displayName = getSessionDisplayName(session);
  const dark = theme?.resolved === "dark";
  const themeLabel = dark ? i18nT("common.themeLight", undefined, "Light") : i18nT("common.themeDark", undefined, "Dark");

  // Desktop: restore the original single-row header. Back → title → view
  // switch (Chat / Research workbench / Agents / Files) → reveal → pi version
  // → footer segments → vault → tags, with compact secondary controls trailing.
  return (
    <div className="@container workspace-session-header relative z-popover border-b border-[var(--border-primary)] flex flex-wrap items-center gap-x-4 gap-y-1.5 px-4 py-2 text-sm" onKeyDown={onHeaderKeyDown} data-testid="session-header" data-tour="G-session-header" data-workspace-palette={theme?.themeName}>
      <YoloSessionBar cwd={session.cwd} />
      {showBack && onBack && (
        <button
          type="button"
          onClick={onBack}
          className="shrink-0 inline-flex items-center justify-center min-w-7 min-h-7 rounded-md text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
          title={i18nT("common.goBack", undefined, "Go back")}
          aria-label={i18nT("common.goBack", undefined, "Go back")}
          data-testid="back-button"
        >
          <Icon path={mdiArrowLeft} size={0.65} />
        </button>
      )}
      <span className="inline-flex items-center gap-0.5 min-w-0 max-w-full">
        {isRenaming ? (
          <InlineRenameInput
            currentName={displayName}
            onConfirm={handleConfirmRename}
            onCancel={endRename}
            className="text-sm font-medium min-w-0"
          />
        ) : (
          <SessionTitleMenu
            name={displayName}
            buttonRef={titleButtonRef}
            onRename={canRename ? () => setIsRenaming(true) : undefined}
            onReveal={onSeekToCard}
            onEditTags={onSetTags ? () => setTagEditSignal((n) => n + 1) : undefined}
            onReload={onRefresh}
          />
        )}
        {onSeekToCard && (
          <button
            type="button"
            onClick={onSeekToCard}
            className="shrink-0 whitespace-nowrap inline-flex items-center justify-center min-w-6 min-h-6 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
            title={i18nT("session.revealInSidebar", undefined, "Reveal in sidebar")}
            aria-label={i18nT("session.revealInSidebar", undefined, "Reveal in sidebar")}
            data-testid="session-header-seek-card"
          >
            <Icon path={mdiDockLeft} size={0.65} />
          </button>
        )}
      </span>
      {/* View selector lives inline next to the title (old single-row layout). */}
      {!hideLayoutSwitch ? <LayoutModeSwitch /> : <WorkspaceNavigation inline />}
      {session.piBelowFloor ? (
        <span className="inline-flex items-center shrink-0">
          <PiBelowFloorWarning session={session} />
        </span>
      ) : (
        session.piVersion && (
          <span className={META_PILL} title="pi version" data-testid="session-header-pi-version">
            pi {session.piVersion}
          </span>
        )
      )}
      {/* Extension UI System (Phase 2): footer-segment decorator slot. */}
      <FooterSegmentSlot session={session} />
      {/* Vault key state for this session (hidden without bindings). */}
      <VaultBindingsChip sessionId={session.id} />
      {onSetTags && (
        <>
          <TagEditor tags={session.tags ?? []} allTags={allTags ?? []} onChange={onSetTags} openSignal={tagEditSignal} />
          {session.openspecPhase && <TagChip label={session.openspecPhase} variant="exec" />}
        </>
      )}
      <div className="ml-auto flex flex-wrap items-center gap-1.5 shrink-0 max-w-full" data-testid="session-header-trailing">
        {(session.uiModules?.length ?? 0) > 0 && onOpenExtensionModulePicker && (
          <button
            type="button"
            onClick={onOpenExtensionModulePicker}
            className="whitespace-nowrap shrink-0 inline-flex items-center gap-1 text-[11px] px-1.5 py-0.5 rounded border border-amber-500/30 text-amber-400 hover:bg-amber-500/15"
            title={i18nT("packages.extensionModules", undefined, "Extension modules")}
            data-testid="open-extension-modules"
          >
            <Icon path={mdiViewGridOutline} size={0.5} />
            {i18nT("packages.modules", undefined, "Modules")}
          </button>
        )}
        <ChangedFilesChip hasFileChanges={hasFileChanges} onOpenDiffView={onOpenDiffView} />
        {isEnded ? (
          <>
            <button
              type="button"
              onClick={() => onResume!("continue")}
              disabled={!!session.resuming}
              className="whitespace-nowrap shrink-0 inline-flex items-center gap-1 text-[11px] px-1.5 py-0.5 rounded border border-green-500/30 text-green-400 hover:bg-green-500/10 disabled:opacity-50 disabled:cursor-not-allowed"
              title={i18nT("session.resumeSessionContinueSameSession", undefined, "Resume session (continue same session)")}
              data-testid="header-resume-button"
            >
              <Icon path={mdiPlayCircleOutline} size={0.5} />
              {i18nT("session.resume", undefined, "Resume")}
            </button>
            <button
              type="button"
              onClick={() => onResume!("fork")}
              disabled={!!session.resuming}
              className="whitespace-nowrap shrink-0 inline-flex items-center gap-1 text-[11px] px-1.5 py-0.5 rounded border border-blue-500/30 text-blue-400 hover:bg-blue-500/10 disabled:opacity-50 disabled:cursor-not-allowed"
              title={i18nT("session.forkSessionNewSessionFromThis", undefined, "Fork session (new session from this point)")}
              data-testid="header-fork-button"
            >
              <Icon path={mdiSourceFork} size={0.5} />
              {i18nT("session.fork", undefined, "Fork")}
            </button>
          </>
        ) : (
          <SessionClock
            startedAt={session.startedAt}
            lastActivityAt={session.lastActivityAt}
            ended={session.status === "ended"}
            className={META_PILL}
          />
        )}
        <WorkspaceBillingControls sessionId={session.id} sessionStatus={session.status} />
        {renderViewMenu?.({ iconOnly: false })}
        {theme && (
          <button
            type="button"
            className="focus-ring inline-flex size-7 shrink-0 items-center justify-center rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--accent-text)]"
            title={themeLabel}
            aria-label={themeLabel}
            onClick={() => theme.setPreference(dark ? "light" : "dark")}
          >
            <Icon path={dark ? mdiWeatherSunny : mdiWeatherNight} size={0.7} />
          </button>
        )}
      </div>
      {/* Flow picker + launch dialog removed; owned by flows-plugin
          command-route claims (/flows, /flows:new, /flows:edit,
          /flows:delete) and SessionFlowActionsClaim. See change:
          pluginize-flows-via-registry. */}
    </div>
  );
}

/**
 * Session-header changed-files summary chip (change: add-change-summary-table).
 * Shows `Changed files +X −Y · N` from the shared session diff. Prefers the
 * integrated `openChanges()` (opens the split Changes section); falls back to
 * the `/session/:id/diff` takeover route when no split workspace is mounted.
 */
function ChangedFilesChip({
  hasFileChanges,
  onOpenDiffView,
}: {
  hasFileChanges?: boolean;
  onOpenDiffView?: () => void;
}) {
  const ws = useOptionalSplitWorkspace();
  const diff = useOptionalSessionDiff();
  const files = diff?.data?.files ?? [];
  const nFiles = files.length;
  const totalAdditions = diff?.data?.totalAdditions;
  const totalDeletions = diff?.data?.totalDeletions;

  const visible = nFiles > 0 || hasFileChanges;
  const activate = ws?.openChanges ?? onOpenDiffView;
  if (!visible || !activate) return null;

  const hasCounts = totalAdditions !== undefined || totalDeletions !== undefined;
  return (
    <button
      type="button"
      onClick={() => activate()}
      data-testid="changed-files-chip"
      className="whitespace-nowrap shrink-0 inline-flex items-center gap-1 text-[11px] px-1.5 py-0.5 rounded border border-emerald-500/30 text-emerald-400 hover:bg-emerald-500/10"
      title={i18nT("diff.changedFiles", undefined, "Changed Files")}
    >
      <Icon path={mdiFileCompare} size={0.5} />
      <span className="@max-[760px]:sr-only">{i18nT("diff.changedFiles", undefined, "Changed Files")}</span>
      {hasCounts && <CountBadges additions={totalAdditions ?? 0} deletions={totalDeletions ?? 0} />}
      {nFiles > 0 && <span>· {nFiles}</span>}
    </button>
  );
}
