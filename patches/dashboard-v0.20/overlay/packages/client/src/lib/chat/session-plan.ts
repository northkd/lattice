import type { ChatMessage } from "./event-reducer.js";

type TodoStatus = "pending" | "in_progress" | "completed";
export type PlanStatus = TodoStatus | "queued" | "blocked" | "failed" | "cancelled";

export interface PlanItem {
  id: string;
  content: string;
  status: PlanStatus;
  activeForm?: string;
}

export interface SessionTodoPlan {
  title?: string;
  items: PlanItem[];
}

export function isPlanTool(name?: string): boolean {
  return name === "todo_write" || name === "TodoWrite" || name === "update_plan";
}

export function parseTodoPlan(args: Record<string, unknown> | undefined): SessionTodoPlan | null {
  const hasTodos = args?.todos !== undefined;
  const entries = hasTodos ? args?.todos : args?.plan;
  if (!Array.isArray(entries) || entries.length === 0 || entries.length > 30) return null;

  const title = typeof args?.title === "string" ? args.title.trim() : undefined;
  if (args?.title !== undefined && !title) return null;

  const items: PlanItem[] = [];
  let hasActiveItem = false;
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") return null;
    const item = entry as Record<string, unknown>;
    const rawContent = hasTodos ? item.content : item.step;
    const content = typeof rawContent === "string" ? rawContent.trim() : "";
    const { status } = item;
    if (!content || (status !== "pending" && status !== "in_progress" && status !== "completed")) return null;
    if (status === "in_progress") {
      if (hasActiveItem) return null;
      hasActiveItem = true;
    }
    const activeForm = typeof item.activeForm === "string" ? item.activeForm.trim() : undefined;
    if (item.activeForm !== undefined && !activeForm) return null;
    items.push({ id: String(items.length), content, status, ...(activeForm && { activeForm }) });
  }
  return { ...(title && { title }), items };
}

export function extractSessionTodoPlan(messages: readonly ChatMessage[]): SessionTodoPlan | null {
  // Live execution starts and JSONL replay both put the complete arguments on this row.
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role !== "toolResult" || !isPlanTool(message.toolName) || message.toolStatus === "error" || message.toolDetails?.ok === false) continue;
    const plan = parseTodoPlan(message.args);
    if (plan) return plan;
  }
  return null;
}

/** Row text of one plan item: the active form while in progress, else its content. */
export function planItemHeadline(item: PlanItem): string {
  return item.status === "in_progress" ? item.activeForm || item.content : item.content;
}

/** The plan item the header focuses: in progress, else blocked/failed, else next pending. */
export function planCurrentItem(items: readonly PlanItem[]): PlanItem | undefined {
  return items.find(item => item.status === "in_progress")
    ?? items.find(item => item.status === "blocked" || item.status === "failed")
    ?? items.find(item => item.status === "pending" || item.status === "queued");
}

/** Plan strip header headline: the active item, else a status sentence. */
export function planHeadline(items: readonly PlanItem[], emptyLabel = "等待制定计划"): string {
  const cancelled = items.filter(item => item.status === "cancelled").length;
  const total = items.length - cancelled;
  const current = planCurrentItem(items);
  return current ? planItemHeadline(current) : items.length === 0 ? emptyLabel
    : total === 0 ? "已取消" : cancelled > 0 ? "计划已结束" : "全部步骤已完成";
}

/** One-line plan summary for the collapsed dock bar: `<title> <headline> <completed>/<total>`. */
export function planSummaryText(plan: SessionTodoPlan): string | undefined {
  if (plan.items.length === 0) return undefined;
  const cancelled = plan.items.filter(item => item.status === "cancelled").length;
  const completed = plan.items.filter(item => item.status === "completed").length;
  const total = plan.items.length - cancelled;
  const count = total > 0 ? ` ${completed}/${total}` : "";
  return `${plan.title ?? "计划"} ${planHeadline(plan.items)}${count}`;
}
