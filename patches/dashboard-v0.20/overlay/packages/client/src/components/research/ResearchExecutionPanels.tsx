import { forwardRef, useImperativeHandle, useRef, useState, useMemo, useEffect, type ForwardedRef } from "react";
import {
  mdiCrown,
  mdiCheckCircle,
  mdiClockOutline,
  mdiAlertCircle,
  mdiRocketLaunchOutline,
  mdiSync,
} from "@mdi/js";
import { Icon } from "@mdi/react";
import { useApiBase } from "../../lib/api/api-context.js";
import { sessionProvenanceMatchesCwd } from "@blackbelt-technology/pi-dashboard-shared/session-creation.js";
import {
  configuredRolesForStage,
  projectExecutionOrigin,
  RESEARCH_STAGE_IDS,
  type ConfiguredRole,
  type ResearchExecution,
  type ResearchExecutionOrigin,
  type ResearchProjection,
  type ResearchSessionInfoLike,
  type StageId,
} from "./research-projection.js";
import { executionRecordStatus, researchStatusLabel, roleLabel } from "./ResearchAgentDetail.js";
import { shortResearchModel } from "./ResearchCommunicationFeed.js";
import { CollapsibleSection } from "./CollapsibleSection.js";
import { Dialog } from "@blackbelt-technology/pi-dashboard-client-utils/Dialog";

import { getMultiAgentTitle } from "./research-presentation.js";
import { cleanTaskHeadline, readableLabel } from "./research-agent-labels.js";
export { getMultiAgentTitle, getAgentMission } from "./research-presentation.js";

export const executionRoleName = (row: ResearchExecution) =>
  row.role ?? (row.kind === "pi-session" ? getMultiAgentTitle(row) : "未报告角色");

/**
 * 专职 Subagent 角色的中英双语友好显示名
 */
export function getSubagentRoleDisplayTitle(rawRole: string): string {
  const short = roleLabel(rawRole);
  const r = short.toLowerCase();
  if (r.includes("mainline") || r.includes("supervis")) {
    return `主线收敛监督 (${short})`;
  }
  if (r.includes("numeric") || r.includes("calc")) {
    return `计算与数值核验 (${short})`;
  }
  if (r.includes("critic") || r.includes("review")) {
    return `苛刻评审与反例核查 (${short})`;
  }
  if (r.includes("theory")) {
    return `理论推导与建模 (${short})`;
  }
  if (r.includes("web-oracle") || r.includes("oracle")) {
    return `外部高阶理论核验 (${short})`;
  }
  if (r.includes("ssh") || r.includes("queue") || r.includes("compute")) {
    return `集群算力与远程作业调度 (${short})`;
  }
  if (r.includes("literature") || r.includes("lit") || r.includes("cite")) {
    return `文献方法溯源与引文核查 (${short})`;
  }
  if (r.includes("model-assessor") || r.includes("assessor")) {
    return `模型交付诊断与路由评估 (${short})`;
  }
  if (r.includes("explorer") || r.includes("explore") || r.includes("idea")) {
    return `独立探索 (${short})`;
  }
  return short;
}

/**
 * 明确区分 Multi-Agent 与 Subagent 与主 Agent 的协作层级关系（使用主题自适应样式）
 */
export function getAgentRelation(
  isCaptain: boolean,
  kind?: string
): { tag: string; label: string; linkText: string; tintClass: string } {
  if (isCaptain) {
    return {
      tag: "主 Agent",
      label: "在本工作区选定、接收主任务的 Pi 会话",
      linkText: "主 Agent",
      tintClass: "tint-action-blue",
    };
  }
  if (kind === "pi-session") {
    return {
      tag: "独立协同会话",
      label: "拥有独立上下文的 Pi 会话，关系以实际记录为准",
      linkText: "独立会话",
      tintClass: "tint-action-blue",
    };
  }
  if (kind === "workflow-step") return { tag: "工作流步骤", label: "正式工作流记录，不代表原生子代理调用", linkText: "工作流记录", tintClass: "tint-action-blue" };
  return {
    tag: "⚡ Subagent 派发微任务",
    label: "由父会话派发的原生子任务，按记录查看执行与结果",
    linkText: "单向任务派发 →",
    tintClass: "tint-action-purple",
  };
}

export function getActualSkills(row: ResearchExecution | undefined, _role?: ConfiguredRole): string[] {
  // Configuration and words in a prompt are not evidence that a tool ran.
  return row?.currentTool ? [row.currentTool] : [];
}

const hasRunningStatus = (row: ResearchExecution) =>
  !["completed", "failed", "blocked", "stopped", "cancelled", "paused"].includes(row.workflowStatus ?? "") &&
  ["streaming", "started", "running", "queued", "pending", "stopping"].includes(row.status);

const EMPTY_SESSION_INFO: Record<string, ResearchSessionInfoLike> = {};
const originBadgeClass = (kind: ResearchExecutionOrigin["kind"]) => kind === "user-created"
  ? "border-sky-500/40 bg-sky-500/10 text-[var(--text-secondary)]"
  : kind === "lead-agent-created" ? "border-purple-500/40 bg-purple-500/10 text-[var(--text-secondary)]"
  : kind === "workflow-created" ? "border-amber-500/40 bg-amber-500/10 text-[var(--text-secondary)]"
  : "border-[var(--border-primary)] bg-[var(--bg-tertiary)] text-[var(--text-tertiary)]";

export function formatTime(iso?: string | null): string {
  if (!iso) return "未记录";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return String(iso);
  return new Date(ms).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

const STAGE_LABELS: Record<StageId, { name: string; desc: string }> = {
  "1-idea": { name: "1. 调研与发散", desc: "文献调研、独立发散、收窄科研问题" },
  "2-experiment": { name: "2. 实验与验证", desc: "可判定实验、数值模拟与运行输出" },
  "3-review": { name: "3. 对抗评审", desc: "多模型族交叉对抗评审、反例寻找与收敛" },
  "4-summary": { name: "4. 结论核对", desc: "主张与实验证据逐条比对与边界确认" },
  "5-writing": { name: "5. 论文与审计", desc: "论文撰写、引用真实性审计与产物打包" },
};

export interface ResearchExecutionPanelsHandle { openStage: (stage: StageId) => void; }

export const ResearchExecutionPanels = forwardRef(function ResearchExecutionPanels({
  projection,
  stage,
  includeUnstaged,
  stale,
  onAgent,
  mainAgentId = null,
  cwd,
  compactStages = false,
  visible = true,
}: {
  projection: ResearchProjection;
  stage: StageId | null;
  includeUnstaged: boolean;
  stale: boolean;
  onAgent: (role: ConfiguredRole, execution?: ResearchExecution) => void;
  activeSessionId?: string;
  mainAgentId?: string | null;
  cwd?: string;
  compactStages?: boolean;
  visible?: boolean;
}, ref: ForwardedRef<ResearchExecutionPanelsHandle>) {
  const apiBase = useApiBase();
  const live = (row: ResearchExecution) => !(stale && row.source === "observation") && hasRunningStatus(row);
  const executions = projection.executions.filter(
    (row) => stage === null || row.stage === stage || (includeUnstaged && !row.stage)
  );

  const run = projection.currentRun;
  const isWorkflowActive = executions.some((row) => live(row));

  // Do not reuse names or creation evidence from another host/workspace while loading.
  const sessionInfoScope = JSON.stringify([apiBase, cwd ?? null]);
  const [sessionInfoCache, setSessionInfoCache] = useState<{ scope: string; rows: Record<string, ResearchSessionInfoLike> }>(
    () => ({ scope: sessionInfoScope, rows: EMPTY_SESSION_INFO }),
  );
  const sessionInfoMap = sessionInfoCache.scope === sessionInfoScope ? sessionInfoCache.rows : EMPTY_SESSION_INFO;

  useEffect(() => {
    if (!visible) return;
    let isMounted = true;
    const loadSessions = async () => {
      try {
        const res = await fetch(`${apiBase}/api/sessions`);
        if (res.ok) {
          const json = await res.json();
          const list = Array.isArray(json) ? json : Array.isArray(json?.data) ? json.data : [];
          const map: Record<string, ResearchSessionInfoLike> = {};
          for (const s of list) {
            if (s && typeof s.id === "string" && s.id) map[s.id] = s;
          }
          if (isMounted) setSessionInfoCache({ scope: sessionInfoScope, rows: map });
        }
      } catch {
        // ignore
      }
    };
    loadSessions();
    const interval = setInterval(loadSessions, 8000);
    return () => {
      isMounted = false;
      clearInterval(interval);
    };
  }, [apiBase, sessionInfoScope, visible]);

  const sessionIdFor = (row: ResearchExecution) => row.sessionId || (row.kind === "pi-session" && row.id.startsWith("session-") ? row.id.slice(8) : row.id);
  const sessionInfoFor = (row: ResearchExecution) => {
    const info = sessionInfoMap[sessionIdFor(row)];
    return info && (!cwd || sessionProvenanceMatchesCwd(info, cwd, cwd)) ? info : undefined;
  };
  const originFor = (row: ResearchExecution): ResearchExecutionOrigin => {
    const info = sessionInfoFor(row);
    const parentIds = [row.parentExecutionId, ...projection.relations.filter(relation => relation.kind === "dispatch" && relation.toExecutionId === row.id).map(relation => relation.fromExecutionId)]
      .filter((id): id is string => !!id && id !== row.id && id !== sessionIdFor(row));
    const parents = new Map(parentIds.map(id => {
      const parent = executions.find(execution => execution.id === id);
      return [parent ? sessionIdFor(parent) : id.replace(/^session-/, ""), id];
    }));
    const observedParent = parents.size === 1 ? [...parents.values()][0] : undefined;
    const origin = projectExecutionOrigin(observedParent ? { ...row, parentExecutionId: observedParent } : row, info, run?.parentSessionId, cwd);
    if (origin.provenance) parents.set(origin.provenance.creatorSessionId, origin.provenance.creatorSessionId);
    if (parents.size > 1 && (row.kind === "pi-session" || row.kind === "native-subagent")) {
      return { ...origin, kind: "lead-agent-created", label: "Agent 派生", creatorSessionId: undefined, creatorLabel: "父关系冲突" };
    }
    const creatorExecution = origin.creatorSessionId ? executions.find(execution => execution.id === origin.creatorSessionId || sessionIdFor(execution) === origin.creatorSessionId) : undefined;
    const creator = creatorExecution ? sessionInfoFor(creatorExecution) : origin.creatorSessionId ? sessionInfoMap[origin.creatorSessionId] : undefined;
    const creatorScope = origin.provenance?.workflowCwd ?? info?.resWorkflow?.canonicalCwd ?? info?.cwd ?? cwd;
    const creatorInScope = creator && (creatorScope ? sessionProvenanceMatchesCwd(creator, creatorScope, cwd) : !!creatorExecution);
    const name = creatorInScope && creator.nameSource !== "firstMessage" ? readableLabel(creator.name).slice(0, 80) : undefined;
    const fallbackName = creatorExecution ? (sessionIdFor(creatorExecution) === mainAgentId ? "主 Agent 会话" : "协作会话") : readableLabel(origin.creatorSessionId) || "协作会话";
    return origin.creatorSessionId
      ? { ...origin, creatorLabel: name && name !== origin.creatorSessionId ? name : fallbackName! }
      : origin;
  };
  const roleNameOf = (row: ResearchExecution) => originFor(row).role ?? executionRoleName(row);
  const configured = stage ? configuredRolesForStage(projection.configuration, stage) : [];
  const roles = new Map<string, ConfiguredRole>(configured.map((role) => [role.name, role]));
  for (const row of executions) {
    const name = roleNameOf(row);
    if (!roles.has(name)) roles.set(name, { name, skills: [] });
  }
  const originText = (row: ResearchExecution) => {
    const origin = originFor(row);
    return `${origin.label}${origin.kind === "unknown" ? "" : ` · 创建者：${origin.creatorLabel}`}${origin.role ? ` · 角色：${roleLabel(origin.role)}` : ""}`;
  };

  const getSessionDisplayName = (sessionExec: ResearchExecution, isCaptain: boolean) => {
    const info = sessionInfoFor(sessionExec);
    const origin = originFor(sessionExec);
    const name = readableLabel(info?.name);
    if (name && info?.nameSource !== "firstMessage") return name;
    if (isCaptain) return "主 Agent";
    const task = cleanTaskHeadline({ task: origin.provenance?.task });
    if (task) return task;
    // A lead-created collaborator is named by its assigned role and creator;
    // never by the raw first prompt.
    if (origin.kind === "lead-agent-created" && origin.role) return `${roleLabel(origin.role)} · 派生协作`;
    if (name) return name;
    const firstMessage = readableLabel(info?.firstMessage);
    if (firstMessage) {
      const clean = firstMessage.replace(/[#*`>]/g, "").replace(/\s+/g, " ").trim();
      return clean.length > 28 ? clean.slice(0, 28) + "…" : clean;
    }
    return "协作会话";
  };

  const captainExecution = useMemo(() => mainAgentId
    ? executions.find(ex => ex.kind === "pi-session" && (sessionIdFor(ex) === mainAgentId || ex.id === mainAgentId)) ?? null
    : null, [executions, mainAgentId]);

  const [stageDrafts, setStageDrafts] = useState<Partial<Record<StageId, string>>>({});

  // Stage independent start state & handlers
  const [startingStageId, setStartingStageId] = useState<string | null>(null);
  const [editingStagePrompt, setEditingStagePrompt] = useState<{
    stageId: StageId;
    stageName: string;
    stageIndex: number;
    promptText: string;
  } | null>(null);
  const [stageStartNotification, setStageStartNotification] = useState<{
    stageName: string;
    message: string;
    type: "success" | "error";
  } | null>(null);

  const launchScope = JSON.stringify([apiBase, cwd]);
  const launchRequest = useRef(0);
  const launchInFlight = useRef(false);
  useEffect(() => {
    setStageDrafts({});
    setEditingStagePrompt(null);
    setStageStartNotification(null);
    setStartingStageId(null);
    launchInFlight.current = false;
    return () => { launchRequest.current += 1; };
  }, [launchScope]);

  const getDefaultStagePrompt = (stageId: StageId, stageName: string, stageIndex: number) => {
    return `【阶段独立启动任务】用户要求独立/提前启动科研工作流的阶段：${stageName}（阶段 ${stageIndex + 1}/5：${stageId}）。

请按以下步骤执行工作：
1. 首先深度总结目前的研究基础与进展现状：
   - 当前已产出的核心结论、假说或已有发现
   - 目前已经具备的代码、数据、文献调研或实验结果
   - 前序阶段已完成的成果与当前阶段的承接关系
2. 然后以清晰友好的方式主动向用户提问，问清楚用户当前提前/独立启动本阶段的具体需求：
   - 您希望本次独立启动重点聚焦在 ${stageName} 的哪个具体目标或任务？
   - 是否有需要优先调整的假设、参数范围、评估指标或写作重点？
   - 请明确告诉我您的指示，我将全力推进本阶段的具体工作！`;
  };

  const handleOpenStagePromptEditor = (stageId: StageId, stageName: string, stageIndex: number) => {
    if (launchInFlight.current) return;
    setStageStartNotification(null);
    setEditingStagePrompt({
      stageId,
      stageName,
      stageIndex,
      promptText: stageDrafts[stageId] ?? getDefaultStagePrompt(stageId, stageName, stageIndex),
    });
  };

  useImperativeHandle(ref, () => ({ openStage(stageId) {
    handleOpenStagePromptEditor(stageId, STAGE_LABELS[stageId].name, RESEARCH_STAGE_IDS.indexOf(stageId));
  } }));

  const handleConfirmStartIndependentStage = async () => {
    if (!editingStagePrompt || !editingStagePrompt.promptText.trim() || launchInFlight.current) return;
    const { stageId, stageName, promptText } = editingStagePrompt;
    const request = ++launchRequest.current;
    launchInFlight.current = true;
    setStartingStageId(stageId);
    setStageStartNotification(null);
    try {
      if (!cwd) throw new Error("未选择工作目录");
      const res = await fetch(`${apiBase}/api/session/spawn`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd, initialPrompt: promptText, joinResWorkflow: true, creationEntryPoint: "research-stage" }),
      });
      const receipt = await res.json().catch(() => ({}));
      if (!res.ok || receipt.success !== true) throw new Error(receipt.error || `创建请求未确认（HTTP ${res.status}）`);
      if (request !== launchRequest.current) return;
      setEditingStagePrompt(null);
      setStageStartNotification({
        stageName,
        message: receipt.simulated === true
          ? `已完成「${stageName}」的模拟启动；未创建真实会话、未调用模型。`
          : `已提交「${stageName}」的新会话启动请求与首条指令；执行结果请在会话与协作记录中查看。`,
        type: "success",
      });
    } catch (error) {
      if (request !== launchRequest.current) return;
      setStageStartNotification({ stageName, message: `创建新会话失败：${error instanceof Error ? error.message : "网络请求异常"}。首条指令已保留。`, type: "error" });
    } finally {
      if (request === launchRequest.current) {
        launchInFlight.current = false;
        setStartingStageId(null);
      }
    }
  };

  const stageProgression = useMemo(() => {
    return RESEARCH_STAGE_IDS.map((stageId) => {
      const stageExecs = projection.executions.filter((ex) => ex.stage === stageId);
      const isCurrent = projection.stage === stageId;
      // Entered is not completed: no artifact or acceptance checkmark exists
      // until a later real run or claim proves it.
      const isEntered = projection.enteredStages.has(stageId) && !isCurrent;
      const hasExecs = stageExecs.length > 0;
      return {
        id: stageId,
        info: STAGE_LABELS[stageId],
        executions: stageExecs,
        isCurrent,
        isEntered,
        hasExecs,
        active: stageExecs.some((ex) => live(ex)),
      };
    });
  }, [projection.executions, projection.stage, projection.enteredStages, stale]);

  const parentById = useMemo(
    () => new Map(executions.filter((ex) => ex.kind === "pi-session").map((ex) => [ex.id, ex] as const)),
    [executions],
  );

  return (
    <div className="research-execution-panels space-y-4">
      {/* Stage Start Notification Banner */}
      {stageStartNotification && !editingStagePrompt && (
        <div
          role={stageStartNotification.type === "error" ? "alert" : "status"}
          className={`win11-card-subtle flex items-start gap-3 border-l-4 p-4 text-xs ${
            stageStartNotification.type === "success"
              ? "border-l-[var(--accent-green)]"
              : "border-l-[var(--accent-red)]"
          }`}
        >
          <Icon
            path={stageStartNotification.type === "success" ? mdiCheckCircle : mdiAlertCircle}
            size={0.8}
            className={
              stageStartNotification.type === "success"
                ? "text-[var(--accent-green)]"
                : "text-[var(--accent-red)]"
            }
          />
          <div className="min-w-0 flex-1">
            <strong className="block font-semibold text-[var(--text-primary)]">
              {stageStartNotification.stageName} 启动反馈：
            </strong>
            <span className="mt-0.5 block leading-relaxed text-[var(--text-secondary)]">
              {stageStartNotification.message}
            </span>
          </div>
          <button
            type="button"
            onClick={() => setStageStartNotification(null)}
            className="win11-btn px-2 py-0.5 text-xs"
          >
            ✕
          </button>
        </div>
      )}

      {/* Prompt Editing Modal for Independent Stage Start */}
      {editingStagePrompt && (
        <Dialog open={visible} onClose={() => { if (!launchInFlight.current) setEditingStagePrompt(null); }} size="full" flush ariaLabel="独立启动阶段会话">
          <div className="win11-card w-full max-h-[88vh] overflow-y-auto p-5 space-y-4 border border-[var(--border-primary)]">
            <div className="flex items-center justify-between border-b border-[var(--border-primary)] pb-3">
              <div className="flex items-center gap-2">
                <Icon path={mdiRocketLaunchOutline} size={0.7} className="text-[var(--accent-primary)]" />
                <h3 className="text-sm font-bold text-[var(--text-primary)]">
                  独立启动阶段会话 · 编辑首条 Prompt（{editingStagePrompt.stageName}）
                </h3>
              </div>
              <button
                type="button"
                disabled={Boolean(startingStageId)}
                onClick={() => setEditingStagePrompt(null)}
                aria-label="关闭阶段启动编辑器"
                className="rounded p-1 hover:bg-[var(--bg-hover)] text-[var(--text-secondary)]"
              >
                ✕
              </button>
            </div>

            <p className="text-xs text-[var(--text-secondary)] leading-relaxed">
              即将为「<strong>{editingStagePrompt.stageName}</strong>」创建独立科研会话，沿用 Pi 的会话配置。您可以在启动前自由修改或补充对新智能体的第一条指令、研究假设、约束条件或提问方向：
            </p>

            {stageStartNotification?.type === "error" && <p role="alert" className="research-warning text-xs">{stageStartNotification.message}</p>}
            <textarea
              data-testid="research-stage-prompt"
              aria-label="阶段首条 Prompt"
              disabled={Boolean(startingStageId)}
              value={editingStagePrompt.promptText}
              onChange={(e) => {
                setStageDrafts(drafts => ({ ...drafts, [editingStagePrompt.stageId]: e.target.value }));
                setEditingStagePrompt({
                  ...editingStagePrompt,
                  promptText: e.target.value,
                });
              }}
              rows={12}
              className="w-full rounded-md border border-[var(--border-primary)] bg-[var(--bg-primary)] p-3 font-mono text-xs text-[var(--text-primary)] focus:outline-none focus:ring-2 focus:ring-[var(--accent-primary)]"
              placeholder="输入该阶段新智能体的第一条启动 Prompt…"
            />

            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[var(--border-primary)]">
              <button
                type="button"
                disabled={Boolean(startingStageId)}
                onClick={() => {
                  const promptText = getDefaultStagePrompt(editingStagePrompt.stageId, editingStagePrompt.stageName, editingStagePrompt.stageIndex);
                  setStageDrafts(drafts => ({ ...drafts, [editingStagePrompt.stageId]: promptText }));
                  setEditingStagePrompt({ ...editingStagePrompt, promptText });
                }}
                className="win11-btn px-3 py-1.5 text-xs text-[var(--text-secondary)]"
              >
                恢复默认模板
              </button>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={Boolean(startingStageId)}
                  onClick={() => setEditingStagePrompt(null)}
                  className="win11-btn px-3.5 py-1.5 text-xs"
                >
                  取消
                </button>
                <button
                  type="button"
                  data-testid="research-stage-launch"
                  disabled={Boolean(startingStageId) || !editingStagePrompt.promptText.trim()}
                  onClick={handleConfirmStartIndependentStage}
                  className="win11-btn-accent px-4 py-1.5 text-xs font-semibold flex items-center gap-1.5"
                >
                  <Icon path={mdiRocketLaunchOutline} size={0.55} />
                  <span>{startingStageId ? "正在提交…" : "确认并新建会话启动"}</span>
                </button>
              </div>
            </div>
          </div>
        </Dialog>
      )}


      {/* =========================================================================
          TAB 2 (or ALL): 工作流进度 · 5大流程进度与独立启动
          ========================================================================= */}
      <CollapsibleSection
          id="research-run-status"
          testId="research-run-status"
          title="工作流执行记录"
          isUpdating={isWorkflowActive}
          defaultOpen={true}
          subtitle="查看真实运行、按阶段新建会话；独立启动不会改写正式阶段或科学验收"
        >
          <div className="space-y-3">
            {/* Current Run Summary Header */}
            <div className="win11-card-subtle flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="text-[13px] font-semibold text-[var(--text-primary)]">
                  {run ? `工作流运行：${run.runId}` : "当前工作流全景进度"}
                </span>
                <span className="rounded border border-[var(--border-primary)] bg-[var(--bg-tertiary)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)]">
                  {run ? researchStatusLabel(run.status) : "暂无正式运行"}
                </span>
                <span className="hidden text-[11px] text-[var(--text-secondary)] md:inline">
                  · 五个阶段支持独立新建会话
                </span>
              </div>

              {captainExecution && (
                <div className="tint-action-orange inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold">
                  <Icon path={mdiCrown} size={0.55} />
                  <span>主会话：{getSessionDisplayName(captainExecution, true)}</span>
                </div>
              )}
            </div>

            {/* 5-Stage Progression Auto-Fit Grid */}
            {!compactStages && <div className="win11-grid-stages">
              {stageProgression.map((item, index) => {
                const isStarting = startingStageId === item.id;
                return (
                  <div
                    key={item.id}
                    className={`win11-card-subtle flex min-w-0 flex-col justify-between p-4 text-xs transition-all ${
                      item.isCurrent
                        ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] shadow-xs"
                        : ""
                    }`}
                  >
                    <div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[13px] font-semibold text-[var(--text-primary)]">
                          {item.info.name}
                        </span>
                        {item.active ? (
                          <span className="tint-action-green inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold">
                            <span className="h-1.5 w-1.5 rounded-full bg-[var(--accent-green)] animate-pulse" />
                            <span>运行中</span>
                          </span>
                        ) : item.isCurrent ? (
                          <span className="tint-action-blue inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold">
                            <span className="h-1.5 w-1.5 rounded-full bg-[var(--accent-primary)]" />
                            <span>已进入</span>
                          </span>
                        ) : item.isEntered ? (
                          <span className="inline-flex items-center gap-1 rounded-full border border-[var(--border-primary)] bg-[var(--bg-tertiary)] px-2 py-0.5 text-[10px] font-semibold text-[var(--text-secondary)]">
                            <span>已进入</span>
                          </span>
                        ) : item.hasExecs ? (
                          <Icon path={mdiClockOutline} size={0.65} className="text-[var(--accent-text)]" />
                        ) : (
                          <span className="rounded bg-[var(--bg-tertiary)] border border-[var(--border-primary)] px-1.5 py-0.5 text-[10px] text-[var(--text-tertiary)]">
                            待触发
                          </span>
                        )}
                      </div>

                      <p className="mt-2 text-xs leading-relaxed text-[var(--text-secondary)]">
                        {item.info.desc}
                      </p>

                      <div className="mt-2.5 font-mono text-[11px] text-[var(--text-tertiary)]">
                        {item.executions.length} 个任务记录
                      </div>
                    </div>

                    <div className="mt-3.5 border-t border-[var(--border-primary)] pt-3">
                      <button
                        type="button"
                        disabled={isStarting}
                        onClick={() => handleOpenStagePromptEditor(item.id, item.info.name, index)}
                        className={`w-full py-1.5 px-3 text-xs ${
                          item.isCurrent ? "win11-btn-accent" : "win11-btn"
                        } disabled:cursor-not-allowed disabled:opacity-50`}
                        title="编辑第一条 Prompt 并独立创建新会话启动此阶段"
                      >
                        <Icon
                          path={isStarting ? mdiSync : mdiRocketLaunchOutline}
                          size={0.55}
                          className={isStarting ? "animate-spin" : ""}
                        />
                        <span>{isStarting ? "创建会话中…" : "独立启动阶段"}</span>
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>}

            {/* Detailed Executions List */}
            <div className="space-y-2.5 pt-2">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold text-[var(--text-primary)]">
                  实际执行记录详情（含 Multi-Agent 会话与 Subagent 子任务）
                </h3>
                <span className="rounded-full bg-[var(--bg-secondary)] border border-[var(--border-primary)] px-2.5 py-0.5 font-mono text-[11px] text-[var(--text-secondary)]">
                  {executions.length} 条
                </span>
              </div>

              {!executions.length ? (
                <div className="win11-card-subtle p-4 text-center text-xs text-[var(--text-secondary)]">
                  本视图尚无实际执行记录。
                </div>
              ) : (
                <ul className="win11-grid-cards">
                  {executions.map((row) => {
                    const isCaptain = captainExecution?.id === row.id;
                    const isLive = live(row);
                    const rName = roleNameOf(row);
                    const parentRow = row.parentExecutionId ? parentById.get(row.parentExecutionId) : undefined;
                    return (
                      <li
                        key={row.id}
                        data-testid="research-execution"
                        className="win11-card-interactive min-w-0 p-3 text-xs"
                      >
                        <button
                          type="button"
                          data-testid={`research-role-${rName}`}
                          className="focus-ring w-full min-w-0 text-left"
                          onClick={() => onAgent(roles.get(rName) ?? { name: rName, skills: [] }, row)}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text-primary)]">
                              {isCaptain && (
                                <Icon path={mdiCrown} size={0.65} className="text-[var(--accent-orange)]" />
                              )}
                              <span>
                                {row.kind === "native-subagent"
                                  ? getSubagentRoleDisplayTitle(rName)
                                  : roleLabel(rName)}
                              </span>
                            </span>
                            <span
                              className={`rounded px-2 py-0.5 text-[10.5px] font-medium border ${
                                isLive
                                  ? "tint-action-green"
                                  : "bg-[var(--bg-secondary)] border-[var(--border-primary)] text-[var(--text-secondary)]"
                              }`}
                            >
                              {executionRecordStatus(row, stale)}
                            </span>
                          </div>

                          <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
                            <span className="rounded border border-[var(--border-primary)] bg-[var(--bg-tertiary)] px-1.5 py-0.5">
                              {originText(row)} · {row.stage ? STAGE_LABELS[row.stage]?.name || row.stage : "阶段未登记"}
                            </span>
                            <span className="truncate font-mono text-[var(--text-primary)] min-w-0" title={(row.observedModel ?? row.requestedModel) ?? undefined}>
                              {(row.observedModel ?? row.requestedModel) ? shortResearchModel(row.observedModel ?? row.requestedModel) : "模型未记录"}
                            </span>
                            {parentRow && (
                              <span className="truncate font-medium text-[var(--accent-text)]">
                                · 派发自 {roleNameOf(parentRow)}
                              </span>
                            )}
                            {row.currentTool && (
                              <span className="truncate font-medium text-[var(--accent-green-text)]">
                                · <code>{row.currentTool}</code>
                              </span>
                            )}
                          </div>
                          {row.prompt && (
                            <span className="mt-1.5 block truncate rounded border border-[var(--border-primary)] bg-[var(--bg-secondary)] px-2 py-1 text-[11px] text-[var(--text-secondary)]">
                              任务: {row.prompt.replace(/\n+/g, " ").slice(0, 75)}…
                            </span>
                          )}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>
      </CollapsibleSection>

      {executions.some(row => row.kind === "workflow-step") && (
        <CollapsibleSection id="research-workflow-step-fallback" title="正式工作流步骤" subtitle="从工作流文件读取的步骤和执行记录" defaultOpen={false}>
          <div className="space-y-2">
            {executions.filter(row => row.kind === "workflow-step").map(row => (
              <button type="button" key={row.id} data-testid="research-workflow-step-record"
                onClick={() => onAgent(roles.get(roleNameOf(row)) ?? { name: roleNameOf(row), skills: [] }, row)}
                className="win11-btn flex w-full justify-between gap-3 px-3 py-2 text-xs">
                <span>{roleNameOf(row)} · {row.workflowKey}</span>
                {row.observedModel && <span className="truncate min-w-0" title={row.observedModel}>记录模型：{shortResearchModel(row.observedModel)}</span>}
                <span>{executionRecordStatus(row, stale)}</span>
              </button>
            ))}
          </div>
        </CollapsibleSection>
      )}
    </div>
  );
});
