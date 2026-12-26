import type { ResearchBlackboardEntry } from "@blackbelt-technology/pi-dashboard-shared/res-workflow.js";
import { SessionCost, type BillingSummary } from "@blackbelt-technology/pi-dashboard-speed-plugin";
import { useEscapeDismiss } from "@blackbelt-technology/pi-dashboard-client-utils/escape-stack";
import { useFocusTrap } from "@blackbelt-technology/pi-dashboard-client-utils/useFocusTrap";
import { useId, useRef } from "react";
import { ResearchRouterDecisions, shortResearchModel, type DisplayCommItem } from "./ResearchCommunicationFeed.js";
import { FlowEvidence, FlowTime } from "./ResearchFlowPanels.js";
import { researchStatusLabel } from "./ResearchAgentDetail.js";
import { isResearchEvidencePath, isSupervisionExternalWait, modelTierLabel, readableLabel } from "./research-agent-labels.js";
import { blackboardForNode, type FlowNode } from "./research-flow-data.js";
import { flowAgentLabel, type FlowAgent } from "./research-flow-graph.js";
import { CARD_HEIGHT, CARD_WIDTH, type Point } from "./research-flow-layout.js";
import type { SupervisionDiagnosisCategory, SupervisionSnapshot } from "./use-research-collaboration.js";

const typeLabels: Record<FlowNode["kind"], string> = {
  main: "Main", router: "Observer", multi: "Multi-Agent", sub: "Subagent", supervisor: "主线监督",
};
const supervisionDiagnosisLabels: Record<SupervisionDiagnosisCategory, string> = {
  ON_TRACK: "主线正常推进 (ON_TRACK)",
  GOAL_COMPLETED: "目标已达成 (GOAL_COMPLETED)",
  SELF_STOPPED: "主线疑似自停 (SELF_STOPPED)",
  RESOURCE_EXTERNAL_WAIT: "等待外部计算/资源 (RESOURCE_EXTERNAL_WAIT)",
  RESOURCE_HARD_BLOCK: "资源硬阻塞 (RESOURCE_HARD_BLOCK)",
  CHARTER_DRIFT_BY_USER: "用户调整研究方向 (CHARTER_DRIFT_BY_USER)",
  METHOD_DEADLOCK: "方法僵局/反复失败 (METHOD_DEADLOCK)",
  CAPABILITY_REPLAN: "需能力重规划 (CAPABILITY_REPLAN)",
  MAIN_ASSERTED_COMPLETE: "主控声明已完成 (MAIN_ASSERTED_COMPLETE)",
  LIP_SERVICE_STALL: "空转/未实质推进 (LIP_SERVICE_STALL)",
};
export const flowStatusKey = {
  in_progress: "running", queued: "pending", idle: "pending", completed: "done", blocked: "blocked", failed: "failed", cancelled: "cancelled",
} as const;
export const flowStatusText = {
  running: ["运行中", "●"], pending: ["等待", "○"], done: ["完成", "✓"],
  blocked: ["受阻", "!"], failed: ["失败", "×"], cancelled: ["已取消", "−"],
} as const;

type StatusLanguage = "en" | "zh";
type OpenFile = (path: string) => void;
type OpenSession = (id: string) => void;
export type FlowHighlight = "lit" | "dim" | undefined;

export function costLabel(cost?: number) {
  return cost != null && Number.isFinite(cost) ? `¥${cost.toFixed(2)}` : "—";
}

function StatusBadge({ agent, language }: { agent: FlowNode; language: StatusLanguage }) {
  const status = agent.statusKey ?? flowStatusKey[agent.tone];
  const label = agent.statusLabel ?? (language === "en" ? status : flowStatusText[flowStatusKey[agent.tone]][0]);
  return <span className="flow-status" data-status={status} title={agent.status}><span className="flow-dot" aria-hidden="true" />{label}</span>;
}

function TypeTag({ kind }: { kind: FlowNode["kind"] }) {
  return <span className="flow-type" data-kind={kind}>{typeLabels[kind]}</span>;
}

export function FlowTaskTarget({ agent }: { agent: FlowNode }) {
  return agent.target && !agent.title.includes(agent.target)
    ? <code className="flow-model flow-ellipsis" style={{ maxWidth: "45%", fontSize: 11 }} title={agent.target}>{agent.target}</code>
    : null;
}

export const subagentGroups = { failed: "失败", running: "运行中", pending: "等待", done: "已完成", cancelled: "已取消" } as const;
export function subagentGroup(agent: FlowAgent): keyof typeof subagentGroups {
  if (agent.tone === "failed") return "failed";
  if (agent.tone === "in_progress") return "running";
  if (agent.tone === "completed") return "done";
  if (agent.tone === "cancelled") return "cancelled";
  return "pending";
}

function SubagentCapsule({ runs, expanded, toggle }: { runs: FlowAgent[]; expanded: boolean; toggle: () => void }) {
  const counts = { failed: 0, running: 0, pending: 0, done: 0, cancelled: 0 };
  for (const run of runs) counts[subagentGroup(run)]++;
  const activity = [counts.running && `${counts.running}跑`, counts.failed && `${counts.failed}错`].filter(Boolean).join(" ");
  const label = `${runs.length} · ${activity || (counts.pending ? `${counts.pending}等` : counts.cancelled ? `${counts.cancelled}取消` : "完成")}`;
  return <button type="button" className="flow-attached flow-capsule" aria-expanded={expanded}
    aria-label={`子任务 ${label}`} title={`子任务 ${runs.length} · ${counts.running} 运行中 · ${counts.failed} 失败 · ${counts.pending} 等待`} onClick={toggle}>
    <span className="flow-segments" aria-hidden="true">
      {(["done", "pending", "running", "failed"] as const).map(key =>
        <i key={key} data-status={key} style={{ flexGrow: counts[key], opacity: counts[key] ? 1 : 0.18 }} />)}
    </span>
    <span className="flow-ellipsis">{label}</span>
  </button>;
}

export function FlowSummary({ agent, cost, billing, language, inspect, onOpenSession, onOpenSubs, onOpenComms }: {
  agent: FlowAgent; cost?: number; billing?: BillingSummary; language: StatusLanguage;
  inspect: (id: string) => void; onOpenSession: OpenSession; onOpenSubs?: () => void; onOpenComms?: () => void;
}) {
  const model = agent.model || agent.requestedModel;
  const session = agent.sessionId || agent.childSessionId;
  return <div className="flow-summary" role="group" aria-label="选中节点详情条">
    <strong className="flow-ellipsis" title={agent.detail || flowAgentLabel(agent)}>{flowAgentLabel(agent)}</strong>
    <span className="flow-model flow-ellipsis" title={model ?? undefined}>{model ? shortResearchModel(model) : "—"}</span>
    <FlowTaskTarget agent={agent} />
    <span className="flow-cost">{billing ? <SessionCost billing={billing} /> : costLabel(cost)}</span>
    <StatusBadge agent={agent} language={language} />
    <button type="button" className="flow-button" aria-haspopup="dialog" onClick={() => inspect(agent.id)}>详情</button>
    {session && <button type="button" className="flow-button" onClick={() => onOpenSession(session)}>打开对话</button>}
    {onOpenSubs && <button type="button" className="flow-button" onClick={onOpenSubs}>查看子任务</button>}
    {onOpenComms && <button type="button" className="flow-button" onClick={onOpenComms}>查看通信</button>}
  </div>;
}

export function FlowAgentCard({ agent, point, cost, billing, language, highlight, selected, onSelect, childCount, childrenOpen,
  runs, subagentsOpen, railOpen, commsOpen, peerCount, inspect, onOpenSession, onToggleChildren, onToggleSubagents, onToggleRail, onOpenComms, onHover }: {
  agent: FlowAgent; point: Point; cost?: number; billing?: BillingSummary; language: StatusLanguage; highlight: FlowHighlight; selected: boolean;
  childCount: number; childrenOpen: boolean; runs: FlowAgent[]; subagentsOpen: boolean; railOpen: boolean; commsOpen: boolean; peerCount: number;
  inspect: (id: string) => void; onSelect: (id: string) => void; onOpenSession: OpenSession; onToggleChildren: (id: string) => void;
  onToggleSubagents: (id: string) => void; onToggleRail: () => void; onOpenComms: (target: HTMLButtonElement) => void; onHover: (id: string | undefined) => void;
}) {
  const { id, kind, code, title, sessionId } = agent;
  const model = agent.model || agent.requestedModel;
  const separateCode = kind === "multi" || kind === "sub";
  const calls = billing?.modelBreakdown?.reduce((sum, row) => sum + row.callCount, 0);
  const cardStatus = agent.statusKey ?? flowStatusKey[agent.tone];
  return <article className="flow-card" data-kind={kind} data-status={cardStatus} data-flow-node={id}
    data-flow-main={kind === "main" || undefined} data-flow-router={kind === "router" || undefined}
    data-highlight={highlight} data-selected={selected || undefined} style={{ left: point.x, top: point.y, width: CARD_WIDTH, height: CARD_HEIGHT }}
    onMouseEnter={() => onHover(id)} onMouseLeave={() => onHover(undefined)}
    onClick={event => { if (!(event.target as Element).closest("button")) onSelect(id); }}>
    <div className="flow-card-line">
      <button type="button" className="flow-card-title flow-ellipsis" aria-haspopup="dialog" title={agent.detail || flowAgentLabel(agent)}
        aria-label={flowAgentLabel(agent)} onFocus={() => onSelect(id)} onClick={() => inspect(id)}>
        {code && !separateCode && <><b>{code}</b> · </>}{title}
      </button>
      <StatusBadge agent={agent} language={language} />
    </div>
    <div className="flow-card-line">
      <span className="flow-role flow-ellipsis" title={agent.role}>{separateCode && code && <>{code} · </>}{agent.role}</span>
      <FlowTaskTarget agent={agent} />
      {sessionId && <button type="button" className="flow-quick" title="进入会话 ↗" aria-label="进入会话 ↗" onClick={() => onOpenSession(sessionId)}>↗</button>}
    </div>
    <div className="flow-card-line">
      <span className="flow-model flow-ellipsis" title={model ?? undefined}>{model ? shortResearchModel(model) : "—"}</span>
      <span className="flow-cost flow-ellipsis">{billing ? <SessionCost billing={billing} /> : costLabel(cost)}</span>
    </div>
    <div className="flow-card-line">
      {runs.length ? <button type="button" className="flow-attached flow-inline-toggle" aria-expanded={subagentsOpen}
        aria-label={`subagent ×${runs.length}`} title={`${subagentsOpen ? "收起" : "展开"}画布子任务`} onClick={() => onToggleSubagents(id)}>
        <span className="flow-ellipsis">{kind === "multi" && childCount > 0 ? "子卡" : typeLabels[kind]}</span>{subagentsOpen ? "▾" : "▸"}
      </button> : <TypeTag kind={kind} />}
      {Boolean(calls) && !(runs.length && peerCount && childCount) && <span className="flow-ellipsis" title={`${calls} 次调用`}>{calls} 次</span>}
      <div className="flow-attached-controls">
        {kind === "sub" && agent.runCount && agent.runCount > 1 && (
          <span className="flow-type" title={`该子代理共复用运行 ${agent.runCount} 次`}>运行 {agent.runCount} 次</span>
        )}
        {childCount > 0 && <button type="button" className="flow-attached" aria-expanded={childrenOpen} onClick={() => onToggleChildren(id)}>+{childCount} 下级</button>}
        {peerCount > 0 && <button type="button" className="flow-attached flow-peer-label" aria-expanded={commsOpen}
          title="查看通信" onClick={event => onOpenComms(event.currentTarget)}>⇄ {peerCount}</button>}
        {runs.length > 0 && <SubagentCapsule runs={runs} expanded={railOpen} toggle={onToggleRail} />}
      </div>
    </div>
  </article>;
}

function DetailChildren({ agents, inspect }: { agents: FlowAgent[]; inspect: (id: string) => void }) {
  return <ul className="flow-detail-children">{agents.map(agent => <li key={agent.id}>
    <button type="button" className="flow-detail-link" title={agent.detail || flowAgentLabel(agent)} data-status={agent.statusKey ?? flowStatusKey[agent.tone]} onClick={() => inspect(agent.id)}>
      <span className="flow-dot" aria-hidden="true" />{flowAgentLabel(agent)}
    </button>
  </li>)}</ul>;
}

function SupervisionDetailSection({ supervision, summary }: { supervision: SupervisionSnapshot; summary: string }) {
  const { diagnosis } = supervision;
  const externalWait = isSupervisionExternalWait(supervision);
  const categoryLabel = diagnosis?.category ? (supervisionDiagnosisLabels[diagnosis.category] ?? diagnosis.category) : null;
  const showDiagnosisSummary = Boolean(diagnosis?.summary?.trim() && diagnosis.summary.trim() !== summary.trim());
  return <section className="flow-detail-supervision">
    <h3>主线监督诊断</h3>
    <dl className="flow-metadata">
      <dt>监督状态</dt><dd className="flow-metadata-prose">{researchStatusLabel(externalWait ? "waiting_external" : supervision.status)}</dd>
      {categoryLabel && <><dt>诊断分类</dt><dd className="flow-metadata-prose">{categoryLabel}</dd></>}
      {showDiagnosisSummary && <><dt>诊断摘要</dt><dd className="flow-metadata-prose">{diagnosis!.summary}</dd></>}
      {diagnosis?.nextAction && <><dt>建议动作</dt><dd className="flow-metadata-prose">{diagnosis.nextAction}</dd></>}
      <dt>连续停滞</dt><dd>{externalWait ? "不计（外部等待中）" : `${supervision.stallRounds} 轮`}</dd>
      {(supervision.fused || supervision.fusedReason) && <>
        <dt>熔断状态</dt>
        <dd className="flow-metadata-prose">{supervision.fusedReason ? `已熔断 · ${supervision.fusedReason}` : "已熔断"}</dd>
      </>}
      {supervision.externalWaitReason && <><dt>外部等待</dt><dd className="flow-metadata-prose">{supervision.externalWaitReason}</dd></>}
      {supervision.nextExternalCheckAt && <><dt>下次复检</dt><dd><FlowTime value={supervision.nextExternalCheckAt} full /></dd></>}
      <dt>/goal 协同</dt><dd className="flow-metadata-prose">{supervision.activeGoalHermes ? "已启用（与 /goal 协同）" : "未启用"}</dd>
      {supervision.lastCheckAt && <><dt>最近巡检</dt><dd><FlowTime value={supervision.lastCheckAt} full /></dd></>}
      {supervision.lastHibernatedAt && <><dt>最近休眠</dt><dd><FlowTime value={supervision.lastHibernatedAt} full /></dd></>}
      {supervision.historyCount > 0 && <><dt>巡检历史</dt><dd>{supervision.historyCount} 条</dd></>}
    </dl>
  </section>;
}

export function FlowDetail({ agent, cost, billing, language, close, children, subagents, moreHistory, entries, related,
  inspect, onOpenComms, onOpenFile, onOpenSession, onRemove }: {
  agent: FlowAgent; cost?: number; billing?: BillingSummary; language: StatusLanguage; close: () => void; children: FlowAgent[];
  subagents: FlowAgent[]; moreHistory: number; entries: readonly ResearchBlackboardEntry[]; related: DisplayCommItem[];
  inspect: (id: string) => void; onOpenComms: (id: string) => void; onOpenFile?: OpenFile; onOpenSession: OpenSession; onRemove?: () => void;
}) {
  const titleId = useId();
  const ref = useRef<HTMLElement>(null);
  useFocusTrap(ref, true);
  useEscapeDismiss(true, close);
  const { id, sessionId, model, requestedModel, planId, taskId } = agent;
  const records = blackboardForNode(agent, entries);
  const conclusion = readableLabel(records.find(entry => entry.category === "conclusion")?.summary);
  const files = [...(agent.evidence ?? []), ...records.flatMap(entry => entry.evidence ?? [])].filter(isResearchEvidencePath);
  return <>
    <button type="button" className="flow-detail-scrim" tabIndex={-1} aria-label="关闭节点详情背景" onClick={close} />
    <aside className="flow-detail" ref={ref} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1}>
      <header className="flow-detail-header">
        <span>Agent 详情</span>
        <button type="button" className="flow-button" aria-label="关闭节点详情" onClick={close}>✕</button>
      </header>
      <div className="flow-detail-body">
        <div className="flow-detail-tags">
          {agent.code && <span className="flow-plan-code" title="完整 Plan ID">{agent.code}</span>}
          <StatusBadge agent={agent} language={language} />
          <TypeTag kind={agent.kind} />
        </div>
        <h2 id={titleId} title={agent.detail || agent.title}>{agent.title}</h2>
        <p>{agent.role} <FlowTaskTarget agent={agent} />
          {agent.sessionName && agent.sessionName !== agent.title && agent.sessionName !== agent.detail && agent.kind !== "main" &&
            <span className="flow-ellipsis" style={{ display: "block" }} title={agent.sessionName}>{agent.sessionName}</span>}
        </p>
        <section><h3>核心产出与结论</h3><p>{agent.summary}</p>
          {conclusion && conclusion !== agent.summary && <p>{conclusion}</p>}
        </section>
        {files.length > 0 && <section><h3>证据文件</h3><FlowEvidence paths={files} onOpen={onOpenFile} /></section>}
        {agent.supervision && <SupervisionDetailSection supervision={agent.supervision} summary={agent.summary} />}
        {agent.detail?.trim() && <section><details><summary>{agent.kind === "sub" ? "原始任务范围" : "任务范围说明"}</summary><p>{agent.detail}</p></details></section>}
        {agent.routerDecision && <ResearchRouterDecisions decisions={[agent.routerDecision]} />}
        {children.length > 0 && <section><h3>下级协作者 · {children.length}</h3><DetailChildren agents={children} inspect={inspect} /></section>}
        {subagents.length > 0 && <section>
          <h3>Subagent · {subagents.length + moreHistory}</h3><DetailChildren agents={subagents} inspect={inspect} />
          {moreHistory > 0 && <p>+{moreHistory} 更多历史</p>}
        </section>}
        {related.length > 0 && <section>
          <h3>通信 · {related.length}</h3>
          {related.slice(0, 3).map(row => <button type="button" className="flow-detail-link" onClick={() => onOpenComms(id)} key={row.id}>
            <span className="flow-peer-label" aria-hidden="true">⇄</span><span><strong>{row.fromLabel} ⇄ {row.toLabel}</strong><br />{row.brief}</span>
          </button>)}
          {related.length > 3 && <button type="button" className="flow-detail-link" onClick={() => onOpenComms(id)}>查看全部通信</button>}
        </section>}
        <section><h3>模型与会话</h3><dl className="flow-metadata">
          <dt>运行模型</dt><dd>{model || "—"}</dd>
          {requestedModel && requestedModel !== model && <><dt>请求模型</dt><dd>{requestedModel}</dd></>}
          {agent.tier && <><dt>模型档位</dt><dd>{modelTierLabel[agent.tier]}</dd></>}
          <dt>会话花费</dt>
          <dd>
            {billing ? <>
              <SessionCost billing={billing} />
              {typeof billing.subagentTotalCost === "number" && billing.subagentTotalCost > 0
                && typeof billing.mainTotalCost === "number" && (
                <span>（主 ¥{billing.mainTotalCost.toFixed(2)} · 子 ¥{billing.subagentTotalCost.toFixed(2)}）</span>
              )}
            </> : costLabel(cost)}
          </dd>
          {agent.runCount && agent.runCount > 1 && <><dt>复用运行</dt><dd>{agent.runCount} 次</dd></>}
          <dt>会话 ID</dt><dd>{sessionId ?? agent.childSessionId ?? "—"}</dd>
          {planId && <><dt>计划记录</dt><dd>{planId}</dd></>}
          {taskId && <><dt>任务记录</dt><dd>{taskId}</dd></>}
        </dl></section>
      </div>
      {(sessionId || onRemove) && <footer className="flow-detail-footer">
        {sessionId && <button type="button" className="flow-button flow-primary" onClick={() => onOpenSession(sessionId)}>进入会话 ↗</button>}
        {onRemove && <button type="button" className="flow-button flow-detach" onClick={onRemove}>解除协作关联</button>}
      </footer>}
    </aside>
  </>;
}
