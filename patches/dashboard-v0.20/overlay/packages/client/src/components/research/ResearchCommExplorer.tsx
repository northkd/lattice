import { useMemo, useState } from "react";
import type { DisplayCommItem } from "./ResearchCommunicationFeed.js";
import { FlowBadge, FlowEvidence, FlowFilterPill, FlowSearch, FlowTime } from "./ResearchFlowPanels.js";
import { isSupervisorRole } from "./research-flow-data.js";

interface Props {
  rows: readonly DisplayCommItem[];
  onOpenFile?: (path: string) => void;
  onOpenSession?: (sessionId: string) => void;
  onLocateNode?: (sessionId: string) => void;
  topologySessionIds?: ReadonlySet<string>;
  clearFilter?: () => void;
}

const filters = [
  { key: "all", label: "全部", tone: undefined },
  { key: "peer", label: "同级协作", tone: "blue" },
  { key: "cross", label: "跨 Plan", tone: "violet" },
  { key: "pending", label: "待回复", tone: "amber" },
] as const;
type Filter = typeof filters[number]["key"];
const scopeBadges = {
  cross: { label: "跨计划", tone: "violet" },
  peer: { label: "同级协作", tone: "blue" },
  router: { label: "路由", tone: "green" },
  supervisor: { label: "监督", tone: "violet" },
  other: { label: "任务往来", tone: "muted" },
} as const;

interface Participant {
  key: string;
  label: string;
  fullLabel: string;
  sessionId?: string;
}

interface Thread {
  key: string;
  participants: [Participant, Participant];
  messages: DisplayCommItem[];
}

function participant(id: string, label: string, fullLabel: string): Participant {
  return { key: id ? `session:${id}` : `label:${fullLabel || label}`, label, fullLabel, sessionId: id || undefined };
}

function endpoints(row: DisplayCommItem): [Participant, Participant] {
  const from = participant(row.fromId, row.fromLabel, row.fromFullLabel);
  const to = row.isBroadcast ? { key: "broadcast", label: row.toLabel, fullLabel: row.toFullLabel }
    : participant(row.toId, row.toLabel, row.toFullLabel);
  return [from, to];
}

function groupThreads(rows: readonly DisplayCommItem[]) {
  const threads = new Map<string, Thread>();
  for (const row of rows) {
    const [from, to] = endpoints(row);
    const pair: Thread["participants"] = from.key <= to.key ? [from, to] : [to, from];
    const key = JSON.stringify(pair.map(agent => agent.key));
    const thread = threads.get(key);
    if (thread) thread.messages.push(row);
    else threads.set(key, { key, participants: pair, messages: [row] });
  }
  return [...threads.values()];
}

function messageScope(row: DisplayCommItem) {
  if (row.crossPlan) return "cross";
  if (row.isPeer) return "peer";
  if ([row.fromRole, row.toRole, row.fromId, row.toId].some(value => value === "router" || value === "research-router")) return "router";
  if (isSupervisorRole(row.fromRole) || isSupervisorRole(row.toRole)) return "supervisor";
  return "other";
}

function scopeCounts(rows: readonly DisplayCommItem[]) {
  const counts = { all: rows.length, peer: 0, cross: 0, pending: 0, router: 0, supervisor: 0, other: 0 };
  for (const row of rows) {
    counts[messageScope(row)]++;
    counts.pending += Number(row.pendingRequest);
  }
  return counts;
}

function ParticipantActions({ agent, side, onOpenSession, onLocateNode, topologySessionIds }: {
  agent: Participant; side: "a" | "b";
} & Pick<Props, "onOpenSession" | "onLocateNode" | "topologySessionIds">) {
  const { sessionId, label, fullLabel } = agent;
  const identity = <><span className="flow-semantic-dot" aria-hidden="true" /><span className="flow-ellipsis">{label}</span></>;
  return <div className="flow-comm-participant" data-direction={side}>
    {sessionId && onOpenSession
      ? <button type="button" className="flow-comm-capsule" title={fullLabel} onClick={() => onOpenSession(sessionId)}>{identity} <span>↗</span></button>
      : <span className="flow-comm-capsule" title={fullLabel}>{identity}</span>}
    {sessionId && onLocateNode && (!topologySessionIds || topologySessionIds.has(sessionId)) &&
      <button type="button" className="flow-comm-locate" aria-label={`在拓扑定位 ${label}`}
        onClick={() => onLocateNode(sessionId)}>在拓扑定位</button>}
  </div>;
}

function DialogueMessage({ row, onOpenFile, onOpenSession, onLocateNode, topologySessionIds }: {
  row: DisplayCommItem;
} & Pick<Props, "onOpenFile" | "onOpenSession" | "onLocateNode" | "topologySessionIds">) {
  const [from, to] = endpoints(row);
  const channel = scopeBadges[messageScope(row)];
  const canLocate = row.fromId && onLocateNode && (!topologySessionIds || topologySessionIds.has(row.fromId));
  const summary = row.fullSummary.trim();
  const body = summary.startsWith(row.brief) ? summary.slice(row.brief.length).trim() : summary;
  const tag = row.pendingRequest ? row.tagLabel.replace(/\s*·\s*待回复$/, "") : row.tagLabel;
  return <article className="flow-comm-message" data-direction={from.key <= to.key ? "a" : "b"}>
    <div className="flow-comm-message-meta">
      <span className="flow-comm-sender"><span title={row.fromFullLabel}>{row.fromLabel}</span> → <span title={row.toFullLabel}>{row.toLabel}</span></span>
      <FlowBadge tone={channel.tone}>{channel.label}</FlowBadge>
      <FlowBadge tone={row.pendingRequest ? "muted" : row.tone}>{tag}</FlowBadge>
      {row.pendingRequest && <FlowBadge tone="amber">待回复</FlowBadge>}
      <FlowTime value={row.createdAt} />
    </div>
    <h3>{row.brief}</h3>
    {body && (summary.length > 160
      ? <details className="flow-comm-disclosure">
        <summary><span>展开全文</span><span>收起</span></summary>
        <p>{summary}</p>
      </details> : <p>{body}</p>)}
    <details className="flow-comm-disclosure">
      <summary><span>展开技术细节</span><span>收起技术细节</span></summary>
      <dl>
        <dt>意图</dt><dd>{row.intentLabel}</dd>
        <dt>类型</dt><dd><code>{row.kind}</code></dd>
        {row.status && <><dt>状态</dt><dd><code>{row.status}</code></dd></>}
        <dt>消息 ID</dt><dd><code>{row.id}</code></dd>
      </dl>
    </details>
    <div className="flow-comm-actions">
      <FlowEvidence paths={row.evidence} onOpen={onOpenFile} />
      {canLocate && <button type="button" title={row.fromFullLabel} onClick={() => onLocateNode(row.fromId)}>定位节点</button>}
      {row.fromId && onOpenSession && <button type="button" title={row.fromFullLabel}
        onClick={() => onOpenSession(row.fromId)}>进入会话 ↗</button>}
    </div>
  </article>;
}

export function ResearchCommExplorer({ rows, onOpenFile, onOpenSession, onLocateNode, topologySessionIds, clearFilter }: Props) {
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [selectedPair, setSelectedPair] = useState<string>();
  const newest = useMemo(() => [...rows].sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0)), [rows]);
  const keyword = query.trim().toLowerCase();
  const matching = useMemo(() => keyword ? newest.filter(row => [
    row.fromLabel, row.toLabel, row.fromFullLabel, row.toFullLabel, row.fromRole, row.toRole,
    row.brief, row.fullSummary, row.tagLabel, row.intentLabel, ...row.evidenceNames,
  ].join("\n").toLowerCase().includes(keyword)) : newest, [newest, keyword]);
  const counts = scopeCounts(matching);
  const filtered = useMemo(() => matching.filter(row => filter === "all" || (filter === "pending" ? row.pendingRequest : messageScope(row) === filter)), [matching, filter]);
  const threads = useMemo(() => groupThreads(filtered), [filtered]);
  const thread = threads.find(item => item.key === selectedPair);
  const messages = thread ? [...thread.messages].reverse() : filtered;
  const summary = scopeCounts(messages);

  return <section className="flow-panel-view" aria-label="Agent 间通信">
    <div className="flow-panel-controls">
      <div className="flow-panel-filters" role="group" aria-label="通信范围">
        {filters.map(({ key, label, tone }) => <FlowFilterPill key={key} label={label} count={counts[key]}
          tone={tone} active={filter === key} onClick={() => { setFilter(key); setSelectedPair(undefined); }} />)}
      </div>
      {clearFilter && <button type="button" className="flow-node-filter" onClick={() => {
        setSelectedPair(undefined);
        clearFilter();
      }}>已筛选当前节点 · 查看全部 ×</button>}
      <FlowSearch label="搜索通信" value={query} onChange={value => { setQuery(value); setSelectedPair(undefined); }} />
    </div>
    <div className="flow-comm-layout">
      <nav className="flow-comm-rail flow-panel-scroll" aria-label="通信对话">
        <button type="button" className="flow-comm-thread flow-comm-timeline" aria-current={!thread} onClick={() => setSelectedPair(undefined)}>
          <span>全部时间流 ({filtered.length})</span>
        </button>
        {threads.map(({ key, participants: [a, b], messages: pairMessages }) => {
          const latest = pairMessages[0]!;
          const pending = pairMessages.some(message => message.pendingRequest);
          return <button type="button" key={key} className="flow-comm-thread" aria-current={thread?.key === key}
            title={`${a.fullLabel} ⇄ ${b.fullLabel}`} onClick={() => setSelectedPair(key)}>
            <span className="flow-comm-thread-line">
              {pending && <span className="flow-semantic-dot" data-tone="amber" title="待回复" role="img" aria-label="待回复" />}
              <strong className="flow-comm-pair"><span className="flow-ellipsis">{a.label}</span> ⇄ <span className="flow-ellipsis">{b.label}</span></strong>
              <span className="flow-count">{pairMessages.length}</span>
            </span>
            <span className="flow-comm-thread-line">
              <FlowTime value={latest.createdAt} />
              <span className="flow-comm-thread-preview flow-ellipsis">{latest.brief}</span>
            </span>
          </button>;
        })}
      </nav>
      <div className="flow-comm-stage">
        <header className="flow-comm-stage-header">
          {thread ? <div className="flow-comm-participants">
            <ParticipantActions agent={thread.participants[0]} side="a" {...{ onOpenSession, onLocateNode, topologySessionIds }} />
            <span className="flow-comm-join" aria-hidden="true">⇄</span>
            <ParticipantActions agent={thread.participants[1]} side="b" {...{ onOpenSession, onLocateNode, topologySessionIds }} />
          </div> : <h2>全部时间流</h2>}
          <div className="flow-comm-thread-summary">
            <span>{summary.all} 条消息</span>
            {(["peer", "cross", "router", "supervisor", "other"] as const).map(key => summary[key] > 0 &&
              <FlowBadge key={key} tone={scopeBadges[key].tone}>{scopeBadges[key].label} {summary[key]}</FlowBadge>)}
            {summary.pending > 0 && <FlowBadge tone="amber">待回复 {summary.pending}</FlowBadge>}
          </div>
        </header>
        <section key={thread?.key ?? "timeline"} className="flow-comm-stream flow-panel-scroll" aria-label="对话消息">
          {messages.length === 0 ? <p className="flow-panel-empty" role="status">
            {rows.length || clearFilter ? "没有符合条件的通信。" : "暂无协作通信。"}
          </p> : <div className="flow-comm-messages" data-threaded={Boolean(thread)}>
            {messages.map(row => <DialogueMessage key={row.id} row={row} {...{ onOpenFile, onOpenSession, onLocateNode, topologySessionIds }} />)}
          </div>}
        </section>
      </div>
    </div>
  </section>;
}
