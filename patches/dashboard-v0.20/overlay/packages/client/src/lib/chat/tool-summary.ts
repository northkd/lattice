/**
 * One-line human summaries for tool calls (`$ <cmd>`, `Read <path>`, …).
 *
 * Single source of truth shared by `ToolCallStep`, `CollapsedToolGroup`, and
 * `ToolBurstGroup` (the live-command chip). Previously duplicated: a rich map
 * in `ToolCallStep` and a bare `bash/read/edit/write` map in
 * `CollapsedToolGroup`, so `grep`/`git`/`glob` degraded to a bare
 * tool name in the collapsed surfaces. DRY, one map. See change:
 * group-tool-call-bursts.
 */

import { resolveToolCallPref } from "@blackbelt-technology/pi-dashboard-shared/display-prefs.js";
import {
  mdiAccountQuestionOutline,
  mdiCodeBraces,
  mdiConsoleLine,
  mdiDatabaseSearchOutline,
  mdiFileDocumentOutline,
  mdiFilePlusOutline,
  mdiFolderSearchOutline,
  mdiFormatListChecks,
  mdiFormatListBulleted,
  mdiMagnify,
  mdiPencil,
  mdiRobotOutline,
  mdiSourceBranch,
  mdiWeb,
  mdiWrenchOutline,
} from "@mdi/js";
import { t } from "../i18n/i18n.js";
import { isPlanTool, parseTodoPlan } from "./session-plan.js";

const COMM_OPAQUE_ID_RE = /^(?:(?:session-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{24,}|#[0-9a-f]{6,})$/i;
const COMM_EMBEDDED_ID_RE = /(?<![a-z0-9])(?:(?:session-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|#[0-9a-f]{6,})(?![a-z0-9])/gi;

export const toolSummaries: Record<string, (args?: Record<string, unknown>) => string> = {
  read: (args) => `Read ${args?.path ?? t("common.file", undefined, "file")}`,
  bash: (args) => `$ ${String(args?.command ?? "")}`,
  edit: (args) => `Edit ${args?.path ?? t("common.file", undefined, "file")}`,
  write: (args) => `Write ${args?.path ?? t("common.file", undefined, "file")}`,
  grep: (args) => `Grep ${args?.pattern ?? ""}`,
  glob: (args) => `Glob ${args?.pattern ?? args?.glob ?? ""}`.trim(),
  find: (args) => `Find ${args?.glob ?? ""}`,
  ls: (args) => `ls ${args?.path ?? "."}`,
  git: (args) => `git ${String(args?.command ?? args?.args ?? "")}`.trim(),
  ask_user: (args) => `${String(args?.title ?? "ask_user")}`,
  research_communication: (args) => {
    const to = typeof args?.to === "string" ? args.to.trim() : "";
    const recipient = to === "parent" ? "父 Agent" : to === "peers" ? "全组同级" : (!to || COMM_OPAQUE_ID_RE.test(to) ? "协作 Agent" : to);
    const action = args?.action;
    const label = action === "pending" ? "查看待处理通信" : action === "ack" ? "确认消息"
      : action === "reply" ? "回复" : action === "report" ? "汇报" : "发消息";
    const summary = typeof args?.summary === "string" ? args.summary.replace(COMM_EMBEDDED_ID_RE, "协作 Agent").replace(/\s+/g, " ").trim() : "";
    const brief = Array.from(summary);
    return [label, to && `给${recipient}`, brief.length > 40 ? `${brief.slice(0, 39).join("")}…` : summary].filter(Boolean).join(" · ");
  },
  ctx_execute: (args) => `ctx_execute ${String(args?.language ?? "")}`.trim(),
  ctx_execute_file: (args) => `ctx_execute_file ${String(args?.path ?? "")}`.trim(),
  ctx_batch_execute: (args) =>
    `ctx_batch_execute ${Array.isArray(args?.commands) ? `${args.commands.length} cmds` : ""}`.trim(),
  ctx_search: (args) =>
    `ctx_search ${Array.isArray(args?.queries) ? `${args.queries.length} queries` : ""}`.trim(),
  ctx_index: (args) => `ctx_index ${String(args?.source ?? args?.path ?? "")}`.trim(),
  ctx_fetch_and_index: (args) => `ctx_fetch_and_index ${String(args?.url ?? args?.source ?? "")}`.trim(),
  ctx_insight: () => `ctx_insight`,
};

/**
 * Structural view of the slot registry (no plugin-runtime import: core stays
 * usable with every plugin absent). `getClaims("tool-renderer")` is already
 * filtered by the enabled-plugin set.
 */
export interface ToolClaimSource {
  getClaims(slotId: "tool-renderer"): ReadonlyArray<ToolPresentationClaim>;
  /** Plugin-declared tool-call categories (manifest `toolCallCategories`), for their default visibility. */
  getToolCallCategories?(): ReadonlyArray<{ id: string; default: boolean }>;
}

/** The presentation fields of a `tool-renderer` claim. */
export interface ToolPresentationClaim {
  pluginId: string;
  toolName?: string;
  summary?(args: Record<string, unknown> | undefined): string;
  icon?: string;
  displayCategory?: string;
}

/** First enabled `tool-renderer` claim for `toolName` that supplies `field`. */
function claimFor<K extends "summary" | "icon" | "displayCategory">(
  registry: ToolClaimSource | null | undefined,
  toolName: string,
  field: K,
): (ToolPresentationClaim & Required<Pick<ToolPresentationClaim, K>>) | undefined {
  if (!registry) return undefined;
  return registry.getClaims("tool-renderer").find((c) => c.toolName === toolName && c[field] !== undefined) as
    | (ToolPresentationClaim & Required<Pick<ToolPresentationClaim, K>>)
    | undefined;
}

const warnedSummaries = new Set<string>();

/** Test seam: forget which claim summaries already warned. */
export function __resetClaimSummaryWarningsForTests(): void {
  warnedSummaries.clear();
}

/**
 * Collapsed-row summary. Resolution: core table → enabled claim `summary` → generic
 * (the bare tool name). A throwing claim summary falls back to generic with one warning
 * per plugin+tool. See change: externalize-flows-and-subagents (D3).
 */
export function getSummary(toolName: string, args?: Record<string, unknown>, registry?: ToolClaimSource | null): string {
  if (isPlanTool(toolName)) {
    const plan = parseTodoPlan(args);
    const completed = plan?.items.filter(item => item.status === "completed").length;
    return plan ? `更新计划 · ${completed}/${plan.items.length} 完成` : "更新计划";
  }
  const fn = toolSummaries[toolName];
  if (fn) return fn(args);
  const claim = claimFor(registry, toolName, "summary");
  if (claim) {
    try {
      return claim.summary(args);
    } catch (err) {
      const key = `${claim.pluginId}:${toolName}`;
      if (!warnedSummaries.has(key)) {
        warnedSummaries.add(key);
        console.warn(`[tool-renderer] summary threw for plugin "${claim.pluginId}" toolName "${toolName}"; using generic summary`, err);
      }
    }
  }
  return toolName;
}

/** The enabled claim's `displayCategory` for a tool, if any (feeds `toolCallPrefKey`). */
export function getClaimDisplayCategory(toolName: string, registry?: ToolClaimSource | null): ToolPresentationClaim["displayCategory"] {
  return claimFor(registry, toolName, "displayCategory")?.displayCategory;
}

/**
 * Whether the tool-call category `key` (from `toolCallPrefKey`) is shown: the stored
 * `toolCalls.<key>`, else the default its declaring plugin gave it, else visible.
 * See change: externalize-flows-and-subagents (C3).
 */
export function isToolCallKindVisible(
  toolCalls: Readonly<Record<string, boolean | undefined>>,
  key: string,
  registry?: ToolClaimSource | null,
): boolean {
  const defaults: Record<string, boolean> = {};
  for (const c of registry?.getToolCallCategories?.() ?? []) defaults[c.id] = c.default;
  return resolveToolCallPref(toolCalls, key, defaults);
}

/**
 * `toolName → mdi icon path` for the per-kind breakdown chips + single-member
 * header glyph. Unknown kinds fall back to a generic wrench. Keys mirror the
 * `toolSummaries` map above (same tool-name space); a plugin tool's icon comes from its
 * enabled claim. See changes: enhance-tool-call-grouping, externalize-flows-and-subagents.
 */
export const toolIcons: Record<string, string> = {
  read: mdiFileDocumentOutline,
  bash: mdiConsoleLine,
  edit: mdiPencil,
  write: mdiFilePlusOutline,
  grep: mdiMagnify,
  glob: mdiFolderSearchOutline,
  find: mdiFolderSearchOutline,
  ls: mdiFolderSearchOutline,
  git: mdiSourceBranch,
  ask_user: mdiAccountQuestionOutline,
  research_communication: mdiRobotOutline,
  ctx_execute: mdiCodeBraces,
  ctx_execute_file: mdiCodeBraces,
  ctx_batch_execute: mdiCodeBraces,
  ctx_search: mdiDatabaseSearchOutline,
  ctx_index: mdiDatabaseSearchOutline,
  ctx_fetch_and_index: mdiWeb,
  ctx_insight: mdiFormatListBulleted,
};

/** mdi icon path for a tool kind; generic wrench for unknown kinds. */
export function getToolIcon(toolName: string, registry?: ToolClaimSource | null): string {
  if (isPlanTool(toolName)) return mdiFormatListChecks;
  return toolIcons[toolName] ?? claimFor(registry, toolName, "icon")?.icon ?? mdiWrenchOutline;
}
