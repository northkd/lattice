import type { ResearchBlackboardEntry, ResearchRouterState } from "@blackbelt-technology/pi-dashboard-shared/res-workflow.js";
import type { ResearchModelTier } from "@blackbelt-technology/pi-dashboard-shared/research-session.js";
import { routerChannelLabel, routerRouteLabel, type ResearchRouterDecision } from "./ResearchCommunicationFeed.js";
import { cleanTaskHeadline, compactSiblingTaskParts, isSupervisionExternalWait, readableLabel, researchQueueWaitReasons, researchRoleLabel, resolveAgentLabel, taskText } from "./research-agent-labels.js";
import { planTaskStatusMeta, summarizePlan, tenurePlans } from "./research-plan-topology.js";
import type { ResearchExecution } from "./research-projection.js";
import type { CollaborationPlan, CollaborationPlanTask, CollaborationSnapshot, CollaborationTenure, SupervisionSnapshot, SupervisionStatus } from "./use-research-collaboration.js";
import { researchStatusLabel } from "./ResearchAgentDetail.js";

export interface FlowNode {
  id: string;
  kind: "main" | "router" | "multi" | "sub" | "supervisor";
  title: string;
  target?: string;
  role: string;
  status: string;
  statusKey?: string;
  statusLabel?: string;
  tone: ReturnType<typeof planTaskStatusMeta>["tone"] | "idle";
  summary: string;
  detail?: string;
  model?: string | null;
  requestedModel?: string | null;
  channel?: string;
  routerDecision?: ResearchRouterDecision;
  supervision?: SupervisionSnapshot | null;
  tier?: ResearchModelTier;
  sessionId?: string;
  childSessionId?: string;
  runCount?: number;
  startedAt?: string;
  endedAt?: string;
  planId?: string;
  taskId?: string;
  tenureId?: string;
  evidence?: readonly string[];
}

export interface ResearchWave {
  plan: CollaborationPlan;
  title: string;
  code: string;
  completed: number;
  effectiveTotal: number;
  tenure: CollaborationTenure;
}

const dated = (value?: string) => Date.parse(value ?? "") || 0;

export function shortTopicHeadline(text: string) {
  const title = text.match(/^[^|｜]{1,14}\s*[|｜]\s*(.+)$/)?.[1]?.trim();
  return title && /[\p{L}\p{N}]/u.test(title) ? title : text;
}

export function isActiveSubagent({ tone }: FlowNode) {
  return tone === "in_progress" || tone === "queued" || tone === "blocked";
}

export function tenureTitles(tenure: CollaborationTenure | undefined, titles: Readonly<Record<string, string>>) {
  if (!tenure) return titles;
  const scoped = { ...titles };
  for (const [id, member] of Object.entries(tenure.snapshots)) {
    const title = readableLabel(member.title);
    if (title) scoped[id] = title;
  }
  return scoped;
}

export function collaborationSessionTitles(snapshot: CollaborationSnapshot | null) {
  const titles: Record<string, string> = {};
  for (const tenure of snapshot?.tenures ?? []) {
    for (const [id, member] of Object.entries(tenure.snapshots ?? {})) {
      const title = readableLabel(member.title);
      if (title) titles[id] = title;
    }
  }
  return titles;
}

export function flowTenurePlans(snapshot: CollaborationSnapshot, tenure: CollaborationTenure) {
  return tenurePlans(snapshot, tenure).filter(plan => plan.tenureId || !plan.createdAt || (
    dated(plan.createdAt) >= dated(tenure.startedAt) && (!tenure.endedAt || dated(plan.createdAt) < dated(tenure.endedAt))
  ));
}

export function mainWavePlans(snapshot: CollaborationSnapshot, tenure?: CollaborationTenure) {
  const plans = tenure ? flowTenurePlans(snapshot, tenure) : snapshot.plans;
  const main = tenure?.mainSessionId ?? snapshot.currentMainSessionId;
  return main ? plans.filter(plan => plan.parentSessionId === main) : plans;
}

export function researchWaves(snapshot: CollaborationSnapshot, titles: Readonly<Record<string, string>>): ResearchWave[] {
  return snapshot.tenures.filter(tenure => tenure.status !== "removed").flatMap(tenure => {
    const labels = tenureTitles(tenure, titles);
    const plans = mainWavePlans(snapshot, tenure)
      .sort((a, b) => dated(b.createdAt) - dated(a.createdAt));
    return plans.map((plan, index): ResearchWave => {
      const summary = summarizePlan(plan, tenure.mainSessionId, labels, Infinity);
      return { plan, title: summary.label, code: `Plan${plans.length - index}`,
        completed: summary.completed, effectiveTotal: summary.effectiveTotal, tenure };
    });
  }).sort((a, b) => dated(b.plan.createdAt) - dated(a.plan.createdAt));
}

export function waveSteps(tasks: readonly CollaborationPlanTask[]): CollaborationPlanTask[][] {
  const byId = new Map(tasks.map(task => [task.id, task]));
  const depths = new Map<string, number>();
  const visiting = new Set<string>();
  function depth(task: CollaborationPlanTask): number {
    const known = depths.get(task.id);
    if (known !== undefined) return known;
    if (visiting.has(task.id)) return -1;
    visiting.add(task.id);
    let level = 0;
    for (const id of task.dependsOn ?? []) {
      const dependency = byId.get(id);
      if (dependency) level = Math.max(level, depth(dependency) + 1);
    }
    visiting.delete(task.id);
    depths.set(task.id, level);
    return level;
  }
  const steps: CollaborationPlanTask[][] = [];
  for (const task of tasks) (steps[depth(task)] ??= []).push(task);
  return steps;
}

const SUPERVISION_STATUS_TONES: Record<SupervisionStatus, FlowNode["tone"]> = {
  provisioning: "queued",
  monitoring: "in_progress",
  standby: "idle",
  hibernated: "idle",
  waiting_external: "queued",
  escalated: "blocked",
  stalled: "failed",
  retired: "completed",
  disabled: "idle",
};

export function isSupervisorRole(role?: string | null): boolean {
  return researchRoleLabel(role) === "主线监督";
}

export function isSupervisionStatus(status?: string | null): status is SupervisionStatus {
  return Boolean(status && Object.hasOwn(SUPERVISION_STATUS_TONES, status));
}

export function supervisionFlowStatus(status: SupervisionStatus, externalWait = false) {
  const label = researchStatusLabel(externalWait ? "waiting_external" : status);
  return {
    status: label,
    statusKey: status,
    statusLabel: label,
    tone: SUPERVISION_STATUS_TONES[status],
  };
}

export function flowStatus(status: string, error?: string): Pick<FlowNode, "status" | "tone" | "statusKey" | "statusLabel"> {
  if (status === "stale") return { status: "观测已过期", tone: "idle" as const };
  if (isSupervisionStatus(status)) return supervisionFlowStatus(status);
  const meta = planTaskStatusMeta(status === "released" ? "ended" : status, error);
  const known = researchStatusLabel(status);
  return {
    status: meta.tone === "cancelled" || known === status ? meta.label : known,
    tone: ["idle", "unknown", "ready", "registered", "paused"].includes(status) ? "idle" as const : meta.tone,
  };
}

export const taskKey = (planId: string, taskId: string) => JSON.stringify([planId, taskId]);

export function compactFlowTaskTitles(nodes: FlowNode[]) {
  const labels = compactSiblingTaskParts(nodes);
  nodes.forEach((node, i) => {
    const { title, target } = labels[i]!;
    node.title = title || node.role;
    node.target = target;
  });
}

export function taskFlowNode(plan: CollaborationPlan, task: CollaborationPlanTask, titles: Readonly<Record<string, string>>,
  execution?: ResearchExecution, member?: CollaborationTenure["snapshots"][string]): FlowNode {
  const role = researchRoleLabel(task.role) || "协作者";
  const status = flowStatus(task.status, task.error);
  const detail = task.task || execution?.prompt;
  return {
    id: taskKey(plan.id, task.id), kind: "multi", role,
    title: shortTopicHeadline(cleanTaskHeadline({ task: detail, sessionId: task.sessionId }, titles)) || role, ...status,
    summary: task.resultSummary?.trim() || task.summary?.trim() || task.error || (task.waitingReason && (researchQueueWaitReasons[task.waitingReason] ?? task.waitingReason))
      || execution?.summary || execution?.error || execution?.output || status.status,
    detail, model: execution?.observedModel || member?.model,
    requestedModel: task.requestedModel || member?.requestedModel || execution?.requestedModel,
    tier: task.modelTier ?? member?.modelTier ?? execution?.modelTier,
    sessionId: task.sessionId, planId: plan.id, taskId: task.id, tenureId: plan.tenureId,
    evidence: [...(task.evidence ?? []), ...(execution?.evidence ?? [])],
  };
}

export function memberFlowNode(sessionId: string, tenure: CollaborationTenure, titles: Readonly<Record<string, string>>,
  execution?: ResearchExecution): FlowNode {
  const member = tenure.snapshots[sessionId];
  const role = researchRoleLabel(member?.role ?? execution?.role) || "协作者";
  const detail = member?.task || execution?.prompt;
  const taskTitle = cleanTaskHeadline({ task: detail, sessionId }, titles);
  const status = flowStatus(member?.status ?? execution?.status ?? "unknown");
  return {
    id: `member:${sessionId}`, kind: "multi", role, sessionId, tenureId: tenure.id,
    title: shortTopicHeadline(taskTitle || resolveAgentLabel({ sessionTitles: titles }, { sessionId, taskId: member?.taskId, role: member?.role })),
    ...status, summary: execution?.summary || execution?.error || status.status, detail,
    model: execution?.observedModel || member?.model, requestedModel: member?.requestedModel || execution?.requestedModel,
    tier: member?.modelTier ?? execution?.modelTier, evidence: execution?.evidence,
  };
}

export function supervisorFlowNode(
  sessionId: string,
  tenure: CollaborationTenure | undefined,
  titles: Readonly<Record<string, string>>,
  execution?: ResearchExecution,
  supervision?: SupervisionSnapshot | null,
): FlowNode {
  const member = tenure?.snapshots[sessionId];
  const role = researchRoleLabel(member?.role ?? execution?.role) || "主线监督";
  const explicitTitle = readableLabel(titles[sessionId]);
  const title = explicitTitle ? shortTopicHeadline(explicitTitle) : "主线监督";
  const status = supervision
    ? supervisionFlowStatus(supervision.status, isSupervisionExternalWait(supervision))
    : flowStatus(member?.status ?? execution?.status ?? (tenure?.status === "historical" ? "retired" : "standby"));
  const summary = supervision?.diagnosis?.summary?.trim()
    || (supervision?.status === "stalled" ? supervision.fusedReason?.trim() : undefined)
    || (supervision?.status === "waiting_external" ? supervision.externalWaitReason?.trim() : undefined)
    || supervision?.fusedReason?.trim()
    || execution?.summary
    || execution?.error
    || status.status;
  return {
    id: `supervisor:${sessionId}`,
    kind: "supervisor",
    role,
    title,
    sessionId,
    tenureId: tenure?.id,
    ...status,
    supervision: supervision ?? null,
    summary,
    detail: member?.task || "跨 Plan 持续巡检当前主线进展，识别停滞与外部等待并在必要时介入协同。",
    model: execution?.observedModel || member?.model,
    requestedModel: member?.requestedModel || execution?.requestedModel,
    tier: member?.modelTier ?? execution?.modelTier,
    evidence: [...(supervision?.diagnosis?.evidence ?? []), ...(execution?.evidence ?? [])],
  };
}

export function routerFlowNode(state: ResearchRouterState | null | undefined, tenure: CollaborationTenure | undefined,
  wave: ResearchWave | undefined): FlowNode {
  const records = [...(state?.recentDecisions ?? []), ...(state?.latestDecision ? [state.latestDecision] : [])];
  const latest = records.filter(row => !tenure || (
    tenure.sessionIds.includes(row.sessionId) && dated(row.decidedAt) >= dated(tenure.startedAt)
    && (!tenure.endedAt || dated(row.decidedAt) < dated(tenure.endedAt))
  )).sort((a, b) => dated(b.decidedAt) - dated(a.decidedAt))[0];
  const linked = wave?.plan.routerDecision;
  const planDecision = linked && (records.find(row => row.decisionId === linked.decisionId) ?? linked);
  const decision: ResearchRouterDecision | undefined = tenure?.status === "historical" ? planDecision ?? latest : latest ?? planDecision;
  const channel = decision?.providerChannel ?? (tenure?.status !== "historical" ? state?.activeChannel : undefined);
  const configured = tenure?.status !== "historical" ? state?.policyModels.find(model => model.channel === channel) ?? state?.policyModels[0] : undefined;
  const model = decision?.routerModelObserved;
  const requestedModel = decision?.routerModelRequested || configured?.id;
  const channelName = channel ? routerChannelLabel(channel) : configured ? routerChannelLabel(configured.channel) : undefined;
  const decisionMetadata = decision ? [routerRouteLabel(decision.route), `${decision.latencyMs} 毫秒`, decision.fallbackUsed ? "已回退" : undefined].filter(Boolean).join(" · ") : undefined;
  return {
    id: "router", kind: "router", title: "旁观路由小模型", role: "旁听分流",
    status: decision ? "已判定" : "就绪", tone: decision ? "completed" : "idle", model, requestedModel, channel: channelName, routerDecision: decision,
    summary: decision ? [decisionMetadata, readableLabel(decision.reason)].filter(Boolean).join(" · ") : "分流器已就绪，等待主控派发任务。",
    detail: channelName ? `${channelName} 通道${decisionMetadata ? ` · ${decisionMetadata}` : ""}` : "旁听主会话，判断任务适合直接执行、子代理分担，还是派发独立协作会话。",
  };
}

function nativeIds(row: { id?: string; nativeRunId?: string; requestId?: string }) {
  return [row.id, row.nativeRunId, row.requestId].filter((id): id is string => Boolean(id));
}

function cleanSubagentText(text: string) {
  return text.replace(/[*`]/g, "").trim().replace(/^(?:(?:Task|任务)\s*[:：]\s*)+/i, "");
}

function subagentTakeaway(sources: readonly (string | undefined)[]) {
  for (const source of sources) {
    const lines = source?.split(/\r?\n/).flatMap(line => {
      if (line.trimStart().startsWith("```")) return [];
      const text = cleanSubagentText(line);
      return /[\p{L}\p{N}]/u.test(text) && !/^error\s*[:：]\s*none$/i.test(text) ? [text] : [];
    });
    if (lines?.length) {
      const text = lines.join("\n");
      if (text === "heartbeat-missing") return "心跳超时";
      return researchQueueWaitReasons[text] ?? researchStatusLabel(text);
    }
  }
}

// Some producers supply richer task metadata than the bounded workbench observation.
interface SubagentExecution extends ResearchExecution {
  childSessionId?: string;
  agent?: string;
  task?: string;
  title?: string;
  label?: string;
  description?: string;
  resultSummary?: string;
  lastMessage?: string;
  provenance?: { task?: string; prompt?: string; summary?: string };
}

interface SubagentRunEntry {
  node: FlowNode;
  tasks: (string | undefined)[];
  summaries: (string | undefined)[];
  ids: string[];
  observed: boolean;
  childSessionId?: string;
  at: number;
}

function subagentTitle(role: string, sources: readonly (string | undefined)[]) {
  let fallback = role;
  for (const source of sources) {
    if (typeof source !== "string" || !source.trim()) continue;
    const title = shortTopicHeadline(taskText(source));
    if (title === "续跑子任务") fallback = title;
    else if (/\p{L}/u.test(title) && researchRoleLabel(title) !== role && !/^error\s*[:：]\s*none$/i.test(title)) return title;
  }
  return fallback;
}

export function directSubagents(snapshot: CollaborationSnapshot | null, executions: readonly SubagentExecution[],
  tenure: CollaborationTenure | undefined, parentId: string, parentExecution?: ResearchExecution,
  sessionTitles: Readonly<Record<string, string>> = {}): FlowNode[] {
  const observed = executions.filter(row => row.kind === "native-subagent"
    && (row.parentExecutionId ? [parentExecution?.id, `session-${parentId}`, parentId].includes(row.parentExecutionId) : row.sessionId === parentId)
    && (!row.startedAt || !tenure || (dated(row.startedAt) >= dated(tenure.startedAt) && (!tenure.endedAt || dated(row.startedAt) < dated(tenure.endedAt))))
    && (!tenure?.endedAt || Boolean(row.startedAt)));
  const queued = (snapshot?.nativeQueue ?? []).filter(row =>
    (row.tenureId ? row.tenureId === tenure?.id : tenure?.status !== "historical")
    && (row.parentSessionId || tenure?.mainSessionId || snapshot?.currentMainSessionId) === parentId);
  const runs: SubagentRunEntry[] = [
    ...observed.map(row => {
      const role = researchRoleLabel(row.role) || researchRoleLabel(row.agent) || "子代理";
      const status = flowStatus(row.status, row.error);
      const sessionId = row.sessionId?.trim();
      const childSessionId = [row.childSessionId?.trim(), sessionId].find(id => id && id !== parentId);
      const tasks = [row.prompt, row.task, row.provenance?.task, row.provenance?.prompt];
      const recent = row.recentOutput?.slice().reverse() ?? [];
      const linkedTitle = sessionId && sessionId !== parentId && sessionId !== childSessionId ? sessionTitles[sessionId] : undefined;
      const summaries = [linkedTitle, row.summary, row.resultSummary, row.provenance?.summary, row.lastMessage, row.output, ...recent];
      const node: FlowNode = { id: `native:${row.id}`, kind: "sub", role, ...status,
        title: role,
        summary: subagentTakeaway([row.summary, row.error, row.output, ...recent]) || status.status,
        detail: tasks.find(value => typeof value === "string" && value.trim()),
        model: row.observedModel, requestedModel: row.requestedModel, tier: row.modelTier, evidence: row.evidence,
        startedAt: row.startedAt, endedAt: row.endedAt,
        ...(childSessionId ? { childSessionId } : {}) };
      return { node, tasks: [...tasks, row.title, row.label, row.description], summaries, ids: nativeIds(row),
        observed: true, childSessionId, at: dated(row.endedAt) || dated(row.lastActivityAt) || dated(row.startedAt) };
    }),
    ...queued.map((row, index) => {
      const role = researchRoleLabel(row.role) || "子代理";
      const status = flowStatus(row.status);
      const childSessionId = row.childSessionId?.trim() || undefined;
      const node: FlowNode = { id: `native-queue:${row.id ?? row.requestId ?? row.nativeRunId ?? index}`, kind: "sub", role, ...status,
        title: role,
        summary: subagentTakeaway([row.queueReason]) || status.status,
        detail: row.task, model: row.model,
        startedAt: row.startedAt, endedAt: row.finishedAt ?? row.releasedAt,
        ...(childSessionId ? { childSessionId } : {}) };
      return { node, tasks: [row.task], summaries: [], ids: nativeIds(row), observed: false, childSessionId,
        at: dated(row.finishedAt) || dated(row.releasedAt) || dated(row.updatedAt) || dated(row.startedAt) || dated(row.createdAt) };
    }),
  ];

  // Stage A: deduplicate the same single run appearing in both observed and queued.
  const byRunId = new Map<string, SubagentRunEntry>();
  const dedupedRuns: SubagentRunEntry[] = [];
  for (const entry of runs.sort((a, b) => Number(b.observed) - Number(a.observed) || b.at - a.at)) {
    const existing = entry.ids.map(id => byRunId.get(id)).find((item): item is SubagentRunEntry => Boolean(item));
    if (existing) {
      existing.tasks.push(...entry.tasks);
      existing.summaries.push(...entry.summaries);
      if (!existing.childSessionId && entry.childSessionId) {
        existing.childSessionId = entry.childSessionId;
        existing.node.childSessionId = entry.childSessionId;
      }
      if (!existing.node.model && entry.node.model) existing.node.model = entry.node.model;
      if (!existing.node.detail && entry.node.detail) existing.node.detail = entry.node.detail;
      existing.node.startedAt ??= entry.node.startedAt;
      existing.node.endedAt ??= entry.node.endedAt;
      existing.at = Math.max(existing.at, entry.at);
      for (const id of entry.ids) byRunId.set(id, existing);
      continue;
    }
    dedupedRuns.push(entry);
    for (const id of entry.ids) byRunId.set(id, entry);
  }

  // Stage B: collapse distinct resume runs belonging to the same childSessionId.
  const groupedByChild = new Map<string, SubagentRunEntry[]>();
  const ungrouped: SubagentRunEntry[] = [];
  for (const entry of dedupedRuns) {
    if (!entry.childSessionId) {
      ungrouped.push(entry);
      continue;
    }
    const group = groupedByChild.get(entry.childSessionId) ?? [];
    group.push(entry);
    groupedByChild.set(entry.childSessionId, group);
  }

  const collapsed = [...ungrouped.map(entry => [entry]), ...groupedByChild.values()].map(group => {
    group.sort((a, b) => Number(isActiveSubagent(b.node)) - Number(isActiveSubagent(a.node))
      || b.at - a.at
      || Number(b.observed) - Number(a.observed));
    const primary = group[0]!;
    const childSessionId = primary.childSessionId;
    const childTitle = childSessionId && childSessionId !== parentId ? sessionTitles[childSessionId] : undefined;
    const title = subagentTitle(primary.node.role, [
      ...group.flatMap(item => item.tasks), childTitle, ...group.flatMap(item => item.summaries),
      ...group.flatMap(item => item.node.evidence ?? []),
    ]);
    const latestAt = group.reduce((max, item) => Math.max(max, item.at), 0);
    const model = primary.node.model || group.find(item => item.node.model)?.node.model;
    const detail = primary.node.detail || group.find(item => item.node.detail)?.node.detail;
    return {
      at: latestAt,
      node: {
        ...primary.node,
        title,
        ...(childSessionId ? { id: `native-session:${childSessionId}`, childSessionId, runCount: group.length } : {}),
        ...(model ? { model } : {}),
        ...(detail ? { detail } : {}),
      },
    };
  });

  const nodes = collapsed
    .sort((a, b) => Number(isActiveSubagent(b.node)) - Number(isActiveSubagent(a.node)) || b.at - a.at)
    .map(({ node }) => node);
  compactFlowTaskTitles(nodes);
  return nodes;
}

export function blackboardForNode(node: FlowNode, blackboard: readonly ResearchBlackboardEntry[]) {
  return blackboard.filter(entry => entry.taskId && entry.planId
    ? entry.taskId === node.taskId && entry.planId === node.planId
    : Boolean(node.sessionId && entry.authorSessionId === node.sessionId && (!entry.planId || entry.planId === node.planId)));
}
