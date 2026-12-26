import type { CollaborationPlan } from "./use-research-collaboration.js";
import type { ResearchBlackboardEntry } from "@blackbelt-technology/pi-dashboard-shared/res-workflow.js";
import type { ResearchModelTier } from "@blackbelt-technology/pi-dashboard-shared/research-session.js";

export const modelTierLabel: Record<ResearchModelTier, string> = {
  intelligence: "智力", commander: "指挥", worker: "工人",
};

/** External resource/HPC wait may report supervision status as either waiting_external or hibernated. */
export function isSupervisionExternalWait(
  supervision?: { status?: string | null; diagnosis?: { category?: string | null } | null } | null,
): boolean {
  return supervision?.status === "waiting_external" || supervision?.diagnosis?.category === "RESOURCE_EXTERNAL_WAIT";
}

export const researchQueueWaitReasons: Record<string, string> = {
  capacity: "等待并发槽位",
  dependencies: "等待前置任务",
  "main-agent-not-selected": "待选主会话",
  "research-session-concurrency-limit": "等待并发槽位",
  "research-session-capacity-limit": "等待会话槽位",
  "research-session-resident-limit": "等待常驻名额",
  "research-session-memory-limit": "等待宿主机内存",
  "research-session-resource-budget-unavailable": "等待主机资源",
  "research-collaboration-multi-capacity": "等待 Multi-Agent 槽位",
  "research-collaboration-subagent-capacity": "等待 Subagent 槽位",
  "subagent-capacity": "等待 Subagent 槽位",
};

const RESEARCH_ROLE_LABELS = new Map([
  ["literature", "文献调研"], ["research-literature", "文献调研"],
  ["numerics", "数值计算"], ["research-numerics", "数值计算"],
  ["theory", "理论推导"], ["research-theory", "理论推导"],
  ["critic", "对抗评审"], ["research-critic", "对抗评审"],
  ["validation", "数据验证"], ["design", "方案设计"], ["reviewer", "代码审查"],
  ["worker", "执行器"], ["scout", "快速侦察"], ["researcher", "资料调研"],
  ["hpc-mail-courier", "HPC 邮件"], ["evidence-auditor", "证据审计"], ["research-coordinator", "主控协调"],
  ["research-mainline-supervisor", "主线监督"], ["mainline-supervisor", "主线监督"],
  ["supervisor", "主线监督"], ["research-supervisor", "主线监督"],
]);

export function researchRoleLabel(value?: string | null, fallback?: (role: string) => string): string {
  const role = readableLabel(value);
  if (!role) return "";
  return RESEARCH_ROLE_LABELS.get(role.toLowerCase()) ?? (fallback?.(role) || role);
}

export function isResearchEvidencePath(path: unknown): path is string {
  return typeof path === "string" && path.trim() === path && path.length > 0 && path.length <= 1024
    && !path.startsWith("/") && !path.includes(":") && !path.includes("\\") && !path.includes("\0")
    && !path.split("/").includes("..");
}

const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const machineId = `(?:session-)?${uuid}|session-[0-9a-f]{24,}|#[0-9a-f]{6,}|(?:dispatch|message)-[0-9a-f]+`;
const opaqueId = new RegExp(`^(?:${machineId}|[0-9a-f]{24,}|[0-9a-f]{8}-[0-9a-f-]+…)$`, "i");
// Bare hex can also be a digest or part of an artifact filename.
const standaloneHex = "(?<![a-z0-9_/.-])(?<!sha256:)[0-9a-f]{24,}(?![a-z0-9_-]|\\.[a-z0-9])";
const embeddedId = new RegExp(`(?<![a-z0-9])(?:${machineId})(?![a-z0-9])|${standaloneHex}`, "gi");

export function isOpaqueSessionId(value?: string | null): boolean {
  return opaqueId.test(value?.trim() ?? "");
}

export function replaceSessionIds(text: string, labelFor: (id: string) => string = () => "协作 Agent"): string {
  return text.replace(embeddedId, id => labelFor(id.replace(/^session-/i, "")));
}

export function readableLabel(value?: string | null): string {
  const label = typeof value === "string" ? value.trim() : "";
  return isOpaqueSessionId(label) ? "" : replaceSessionIds(label);
}

const generatedBlackboardTitles = {
  report: ["Report", "研究报告"], decision: ["Decision", "研究决策"], communication: ["Conclusion", "研究结论"],
} as const;

export function researchBlackboardTitle(entry: ResearchBlackboardEntry): string {
  const generated = entry.source === "explicit" ? undefined : generatedBlackboardTitles[entry.source];
  if (generated && entry.title === `${generated[0]} from ${entry.authorRole}`) return `${generated[1]} · ${researchRoleLabel(entry.authorRole)}`;
  return readableLabel(entry.title) || "研究记录";
}

type LabelMap = Readonly<Record<string, string>>;

export function cleanTaskHeadline(task: { task?: string | null; sessionId?: string | null }, sessionTitles?: LabelMap): string {
  const linked = task.sessionId && readableLabel(sessionTitles?.[task.sessionId]);
  if (linked) return linked;
  const text = (task.task ?? "").trim().replace(/^(?:(?:任务名|会话名建议|目标|科研补缺|科研首次全程分析)\s*[：:]\s*)+/, "");
  const first = text.split(/[。！？\n]|\.\s/, 1)[0] ?? "";
  return readableLabel(first.replace(/[（(]\s*mp-\d+\s*[）)]/gi, "").replace(/\s+/g, " "));
}

export function stripCommonTaskPrefix(titles: readonly string[], projectFolder = ""): Map<string, string> {
  const folder = projectFolder.trim();
  const displayTitles = new Map<string, string>();
  const groups = new Map<string, { title: string; suffix: string }[]>();
  for (const rawTitle of new Set(titles)) {
    displayTitles.set(rawTitle, rawTitle);
    const title = rawTitle.trim();
    const afterFolder = folder && title.startsWith(folder) ? title.slice(folder.length) : "";
    const folderSeparator = /^(?:\s*[|｜：:—]|\s+-\s+)/.exec(afterFolder);
    if (afterFolder && (folderSeparator || /^\s/.test(afterFolder) || /\p{Script=Han}$/u.test(folder))) {
      const suffix = afterFolder.slice(folderSeparator?.[0].length ?? 0).trim();
      if (suffix) {
        displayTitles.set(rawTitle, suffix);
        continue;
      }
    }
    const separator = /[|｜：:—]|\s+-\s+/.exec(title);
    if (!separator || separator.index === 0) continue;
    const prefix = title.slice(0, separator.index).trim();
    const suffix = title.slice(separator.index + separator[0].length).trim();
    if (!suffix) continue;
    const group = groups.get(prefix) ?? [];
    group.push({ title: rawTitle, suffix });
    groups.set(prefix, group);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    for (const { title, suffix } of group) displayTitles.set(title, suffix);
  }
  return displayTitles;
}

type CompactTaskParts = { title: string; target?: string };

const taskWrappers = /^(?:(?:(?:Task|任务)\s*[:：]|Plan\d+(?:\.\d+)*\s*[·:：—-]|请你?|帮我|独立|严格|仅(?!输出)|只看|只读(?:复核|检查|审阅|审计|侦察|排查)?|Read-only(?: inspection| audit| review)?(?: of)?\b)[：:\s]*)+/i;
const taskConstraints = /(?:禁止写入|不改不联网|不改文件|不修改|勿看|不要修改|外发|仅输出|输出不超过|控制字数|do not modify|no edits)[^，,。；;]*|短答|简短建议|简短汇报|\b(?:anti-defensive-writing|humanizer)\b/gi;
const taskPath = /(?<![\p{L}\p{N}_./-])(?:\/?(?:[\p{L}\p{N}_.-]+\/)+[\p{L}\p{N}_.-]+?\/?|[\w.-]+\.[a-z][\w-]*)(?=的|及|[^\p{L}\p{N}_./-]|$)/iu;

const inspectionHeader = /^(?:Task\s*:\s*)?Read-only inspection\.\s*Do not modify files or run state-changing commands\.\s*/i;
const resumePreamble = /^(?:you are (?:reviving|resuming|continuing)\b|(?:continue|resume) (?:the |a )?(?:previous|prior|last)\b|(?:你(?:正在|在|将)?|正在)?(?:恢复|继续|续接|续跑)(?:之前|上次|上一次|上一轮|先前|原来|此前)的?(?:子代理|子任务|任务|会话|对话|工作))/i;
const followUp = /(?:\b(?:follow-up|new instruction|resume)|新指令|后续指令)\s*[:：]\s*/i;
const resumeInstruction = /(?:\b(?:(?:original |your )?task|goal)|原始任务|原任务|任务|目标)\s*[:：]\s*/i;

// pi-subagents puts the follow-up after run metadata. Completed queue rows can end mid-header.
function resumeBody(text: string) {
  const instruction = followUp.exec(text) ?? resumeInstruction.exec(text);
  if (instruction) return text.slice(instruction.index + instruction[0].length);
  const rest = text.replace(/^[^。！？\n,，;；:：.]*[。！？\n,，;；:：.]+/, "").trim();
  return rest === text || /^(?:Original (?:run|agent|session)|Use the stored session)/i.test(rest) ? "" : rest;
}

export function taskText(raw: string) {
  let text = raw.replace(/[\x60*]/g, "").trim().replace(inspectionHeader, "").replace(taskWrappers, "");
  // Review fanout lists quoted files after three fixed lines, beyond the 240-character queue preview.
  if (text.startsWith("Review the diff and these files for correctness,")) {
    text = text.match(/^"([^"\n]+)"$/m)?.[1] ?? "";
  }
  const resumed = resumePreamble.test(text);
  const body = resumed ? resumeBody(text).trim().replace(taskWrappers, "") : text;
  const headline = cleanTaskHeadline({ task: body })
    .replace(taskWrappers, "").replace(taskConstraints, "")
    .replace(/^[·\s]+|[，,；;·\s.]+$/g, "").replace(/等$/, "").trim();
  return /\p{L}/u.test(headline) ? headline : resumed ? "续跑子任务" : "";
}

function primaryPath(text: string) {
  const path = text.match(taskPath)?.[0];
  return path && !/^[A-Z]+\d*\/[A-Z]+\d*$/.test(path) ? path : undefined;
}

function taskTopic(raw: string, detail?: string) {
  let text = taskText(raw);
  const path = primaryPath(text);
  // Linked session names can replace the headline while the prompt still identifies the file.
  const source = path ?? (detail && detail !== raw ? primaryPath(taskText(detail)) : undefined);
  const shortPath = source?.split("/").filter(part => part && part !== "." && part !== "..").slice(-2).join("/");
  const file = shortPath?.split("/").at(-1);
  if (path) {
    const start = text.indexOf(path);
    const before = text.slice(0, start).trim();
    const after = text.slice(start + path.length).replace(/^\s*(?:及其对应说明|及对应回复图注和底表|的|for\b)\s*/i, "");
    text = before + (/\p{Script=Han}$/u.test(before) ? "" : " ") + after;
  }
  const clauses = text.split(/[，,；;]/).map(part => part.trim()).filter(Boolean);
  const focus = clauses.find(part => /^侧重\s*[:：]?\s*\S/.test(part));
  const topic = focus?.replace(/^侧重\s*[:：]?\s*/, "") || clauses[0] || "";
  const generation = topic.match(/^第\d+代(?=\S)/)?.[0] ?? "";
  const action = topic.slice(generation.length).replace(/的证据和缺口$/, "").replace(/\s+/g, " ").replace(/^[·\s]+/, "").trim();
  const target = action && file?.includes(".") ? file : shortPath;
  return { title: action || target || "", target, shortPath, generation };
}

const words = new Intl.Segmenter("zh", { granularity: "word" });

function capTaskTitle(text: string) {
  // Allow about 16 full-width characters or 32 Latin characters.
  const width = (value: string) => value.replace(/[^\x00-\x7f]/g, "xx").length;
  if (width(text) <= 32) return text;
  let end = 0;
  let remaining = 32;
  for (const { segment, index } of words.segment(text)) {
    remaining -= width(segment);
    if (remaining < 0) break;
    if (remaining <= 14 && /^[与和及、]$/.test(segment)) break;
    end = index + segment.length;
  }
  return (end ? text.slice(0, end) : text.slice(0, 32)).trimEnd().replace(/(?:\s+(?:the|of|for|and|to|a)|[的与和及、])+$/i, "");
}

export function extractCompactTaskParts(rawTitle: string, siblingTitles?: readonly string[]): CompactTaskParts {
  const titles = siblingTitles?.length ? [...new Set([rawTitle, ...siblingTitles])] : [rawTitle];
  return compactSiblingTaskParts(titles)[0]!;
}

export function compactTaskDisplayTitle(rawTitle: string, siblingTitles?: readonly string[]): string {
  return extractCompactTaskParts(rawTitle, siblingTitles).title;
}

export function compactSiblingTaskTitles(titles: readonly string[]): Map<string, string> {
  const raw = [...new Set(titles)];
  const parts = compactSiblingTaskParts(raw);
  return new Map(raw.map((key, i) => [key, parts[i]!.title || "子任务"]));
}

// Keep one result per run, including siblings whose original prompts are identical.
export function compactSiblingTaskParts(titles: readonly (string | { title: string; detail?: string; role?: string })[]): CompactTaskParts[] {
  const parts = titles.map(row => {
    const part = typeof row === "string" ? taskTopic(row) : taskTopic(row.title, row.detail);
    if (!/\p{L}/u.test(part.title)) {
      const role = typeof row === "string" ? "" : taskText(researchRoleLabel(row.role)) || "子任务";
      const numbered = typeof row === "string" && /^[·#\d]/.test(row.trim());
      part.title = part.target || role || (titles.length > 1 || numbered ? "子任务" : "");
    }
    return part;
  });
  const distinct = [...new Set(parts.map(part => part.title))].sort();
  const labels = new Map<string, string>();
  // In lexical order the longest shared prefix is always with a neighbor.
  for (const [index, title] of distinct.entries()) {
    let shared = 0;
    for (const other of [distinct[index - 1], distinct[index + 1]]) {
      if (!other) continue;
      let i = 0;
      while (i < title.length && title[i] === other[i]) i++;
      if (i < 2 || i === title.length) continue;
      // Short scientific identifiers (Ba, S20) still give the action useful context.
      if (/^[A-Z][a-z]?\d*\s+$/.test(title.slice(0, i))) continue;
      if (/\p{Script=Han}/u.test(title[i]!)) i = words.segment(title).containing(i)?.index ?? i;
      // Keep whole filenames and Latin words when only their first letters match.
      if (/[\w.-]/.test(title[i - 1]!) && /[\w.-]/.test(title[i]! + (other[i] ?? ""))) {
        while (i && /[\w.-]/.test(title[i - 1]!)) i--;
      }
      if (title[i - 1] === "第" && /\d/.test(title[i]!)) i--;
      const tail = title.slice(i).replace(/^[\s/·:：，,；;|｜—-]+/, "");
      if (tail.length > 1 && /\p{L}/u.test(tail)) shared = Math.max(shared, title.length - tail.length);
    }
    labels.set(title, title.slice(shared));
  }

  const groups = new Map<string, typeof parts>();
  for (const part of parts) {
    const label = labels.get(part.title)!;
    if (part.title === part.target) part.target = label;
    const capped = label === part.target ? label : capTaskTitle(label);
    part.title = /\p{L}/u.test(capped) ? capped : part.title;
    const group = groups.get(part.title) ?? [];
    group.push(part);
    groups.set(part.title, group);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const paths = new Set(group.map(part => part.shortPath));
    const useParent = new Set(group.map(part => part.target)).size < paths.size;
    for (const part of group) {
      if (useParent && part.shortPath) part.target = part.shortPath;
      if (paths.size > 1 && part.target && !part.title.includes(part.target)) part.title += " · " + part.target;
      else if (part.generation) part.title = part.generation + part.title;
    }
  }
  const counts = new Map<string, number>();
  for (const { title } of parts) counts.set(title, (counts.get(title) ?? 0) + 1);
  const numbered = new Map<string, number>();
  return parts.map(({ title, target }) => {
    if (counts.get(title)! > 1) {
      let n = (numbered.get(title) ?? 0) + 1;
      while (counts.has(title + " #" + n)) n++;
      numbered.set(title, n);
      title += " #" + n;
    }
    return { title, ...(target && { target }) };
  });
}

export interface AgentLabelLookups {
  mainSessionId?: string | null;
  sessionTitles?: LabelMap;
  sessionRoles?: LabelMap;
  sessionTaskLabels?: LabelMap;
  sessionTaskIds?: LabelMap;
  planTaskLabels?: LabelMap;
  planTaskRoles?: LabelMap;
  taskLabels?: LabelMap;
}

export function buildPlanLabelLookups(plans: readonly CollaborationPlan[]) {
  const planTaskLabels: Record<string, string> = Object.create(null);
  const planTaskRoles: Record<string, string> = Object.create(null);
  const sessionTaskLabels: Record<string, string> = Object.create(null);
  const sessionTaskIds: Record<string, string> = Object.create(null);
  const sessionRoles: Record<string, string> = Object.create(null);
  const taskLabels: Record<string, string> = Object.create(null);
  const seenTasks = new Set<string>();
  for (const plan of plans) {
    for (const task of plan.tasks) {
      const key = `${plan.id}:${task.id}`;
      const headline = cleanTaskHeadline(task);
      const role = readableLabel(task.role);
      if (headline) planTaskLabels[key] = headline;
      if (role) planTaskRoles[key] = role;
      if (task.sessionId) {
        sessionTaskIds[task.sessionId] = task.id;
        if (headline) sessionTaskLabels[task.sessionId] = headline;
        if (role) sessionRoles[task.sessionId] = role;
      }
      // A bare task ID is only a reliable lookup within one plan.
      if (seenTasks.has(task.id)) delete taskLabels[task.id];
      else if (headline) taskLabels[task.id] = headline;
      seenTasks.add(task.id);
    }
  }
  return { planTaskLabels, planTaskRoles, sessionTaskLabels, sessionTaskIds, sessionRoles, taskLabels };
}

export function resolveAgentLabel(lookups: AgentLabelLookups, endpoint: {
  sessionId?: string | null;
  taskId?: string | null;
  planId?: string | null;
  role?: string | null;
  peer?: boolean;
  communication?: boolean;
}): string {
  const { sessionId, planId } = endpoint;
  const taskId = endpoint.taskId || (sessionId && lookups.sessionTaskIds?.[sessionId]);
  const title = sessionId && readableLabel(lookups.sessionTitles?.[sessionId]);
  if (sessionId && sessionId === lookups.mainSessionId) {
    return endpoint.communication ? "主 Agent" : title || "主 Agent";
  }
  const key = planId && taskId && `${planId}:${taskId}`;
  const headline = title || (key && readableLabel(lookups.planTaskLabels?.[key]))
    || (sessionId && readableLabel(lookups.sessionTaskLabels?.[sessionId]))
    || (taskId && readableLabel(lookups.taskLabels?.[taskId]))
    || (sessionId && readableLabel(lookups.taskLabels?.[sessionId]));
  if (headline) return headline;
  const role = readableLabel(endpoint.role) || (key && readableLabel(lookups.planTaskRoles?.[key]))
    || (sessionId && readableLabel(lookups.sessionRoles?.[sessionId]));
  return researchRoleLabel(role) || readableLabel(taskId) || (endpoint.peer ? "同级 Agent" : "协作 Agent");
}
