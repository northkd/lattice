import { mdiFormatListChecks } from "@mdi/js";
import { Icon } from "@mdi/react";
import { useId, useState, type ReactNode } from "react";
import { type PlanItem, type PlanStatus, planCurrentItem, planHeadline, planItemHeadline } from "../../lib/chat/session-plan.js";
import "./claude-plan-strip.css";

const statusDisplay: Record<PlanStatus, { mark: string; label: string }> = {
  completed: { mark: "✓", label: "已完成" },
  in_progress: { mark: "●", label: "进行中" },
  pending: { mark: "○", label: "待办" },
  queued: { mark: "○", label: "排队中" },
  blocked: { mark: "!", label: "受阻" },
  failed: { mark: "!", label: "失败" },
  cancelled: { mark: "—", label: "已取消" },
};

/** One checklist row's height in px (`claude-plan-strip__item` min-height). */
const PLAN_ROW_PX = 24;

export function ClaudePlanStrip({
  title = "计划",
  items,
  emptyLabel = "等待制定计划",
  controls,
  defaultExpanded,
  expansionKey,
  onSelectItem,
  maxVisibleRows,
  testId = "claude-plan-strip",
}: {
  title?: string;
  items: readonly PlanItem[];
  emptyLabel?: string;
  controls?: ReactNode;
  defaultExpanded?: boolean;
  expansionKey?: string;
  onSelectItem?: (item: PlanItem) => void;
  /** Cap the checklist to this many visible rows; the rest scrolls vertically. */
  maxVisibleRows?: number;
  testId?: string;
}) {
  const listId = useId();
  const [expandedChoice, setExpandedChoice] = useState<{ key?: string; expanded: boolean }>();
  const completed = items.filter(item => item.status === "completed").length;
  const cancelled = items.filter(item => item.status === "cancelled").length;
  const total = items.length - cancelled;
  const percent = total > 0 ? Math.round(completed / total * 100) : 0;
  const headline = planHeadline(items, emptyLabel);
  const current = planCurrentItem(items);
  const manualExpanded = expandedChoice?.key === expansionKey ? expandedChoice?.expanded : undefined;
  const expanded = items.length > 0 && (manualExpanded ?? defaultExpanded ?? !!current);

  return (
    <div className="claude-plan-strip" data-testid={testId}>
      <div className="claude-plan-strip__header">
        <button type="button" className="claude-plan-strip__toggle" aria-expanded={expanded} aria-controls={listId}
          aria-label={`${title} ${headline}`} disabled={items.length === 0}
          onClick={() => setExpandedChoice({ key: expansionKey, expanded: !expanded })}>
          <span className="claude-plan-strip__marker" aria-hidden="true">{expanded ? "▾" : "▸"}</span>
          <Icon path={mdiFormatListChecks} size={0.61} aria-hidden="true" />
          <span className="claude-plan-strip__title" title={title}>{title}</span>
          <strong className="claude-plan-strip__headline" title={headline}>{headline}</strong>
          {cancelled > 0 && <span className="claude-plan-strip__cancelled">已取消 {cancelled}</span>}
          {total > 0 && <span className="claude-plan-strip__count">{completed}/{total}</span>}
        </button>
        {total > 0 && (
          <span className="claude-plan-strip__meter" role="progressbar" aria-label="计划完成进度"
            aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} aria-valuetext={`${completed}/${total}`}>
            <span style={{ width: `${percent}%` }} />
          </span>
        )}
        {controls && <div className="claude-plan-strip__controls">{controls}</div>}
      </div>
      <ul
        key={expansionKey}
        id={listId}
        role="list"
        className="claude-plan-strip__list"
        data-max-rows={maxVisibleRows}
        hidden={!expanded}
        style={maxVisibleRows !== undefined ? { maxHeight: `${maxVisibleRows * PLAN_ROW_PX}px` } : undefined}
      >
        {expanded && items.map(item => {
          const { label, mark } = statusDisplay[item.status];
          const pill = item.status === "blocked" || item.status === "failed";
          const text = planItemHeadline(item);
          const line = <>
            <span className="claude-plan-strip__marker" aria-hidden="true">{mark}</span>
            <span className="claude-plan-strip__text" title={text}>{text}</span>
            <span className={pill ? "claude-plan-strip__status" : "sr-only"}>{label}</span>
          </>;
          return (
            <li key={item.id} data-status={item.status}>
              {onSelectItem ? (
                <button type="button" className="claude-plan-strip__item" onClick={() => onSelectItem(item)}>{line}</button>
              ) : <span className="claude-plan-strip__item">{line}</span>}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
