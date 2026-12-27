import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { usePluginSocket, useShellConnectionStatus } from "@blackbelt-technology/dashboard-plugin-runtime";
import type { ServerToBrowserMessage } from "@blackbelt-technology/pi-dashboard-shared/browser-protocol.js";
import { ApiHttpError, fetchJson } from "../../lib/api/fetch-json.js";
import { createResearchPoll, RESEARCH_READ_TIMEOUT_MS } from "../../lib/api/research-poll.js";
import type { ResearchSessionInfoLike } from "./research-projection.js";
import { inferPlatform, pathKey } from "@blackbelt-technology/pi-dashboard-shared/session-group-path.js";
import { useApiBase } from "../../lib/api/api-context.js";
import { ResearchCharterBindingControls } from "./ResearchCharterBindingControls.js";

interface MainAgentSession {
  id: string;
  name?: string;
  cwd: string;
  model?: string;
  status: "active" | "idle" | "streaming" | "ended";
}

type SessionRow = ResearchSessionInfoLike & { id: string; cwd: string; status: string; model?: string; originDeviceId?: string; driver?: string };
const SESSION_FIELDS = ["status", "name", "nameSource", "model", "cwd", "driver", "originDeviceId", "resWorkflow", "researchSession", "sessionCreation", "pluginRefs", "firstMessage"];

/** The selector and execution panel share one project session list. */
export function useResearchMainAgent({ cwd, visible, connectionGeneration, managed }: {
  cwd: string;
  visible: boolean;
  connectionGeneration?: number;
  managed: { selectedId: string | null; pending: boolean; available: boolean; error: string | null; select(id: string): void };
}) {
  const apiBase = useApiBase();
  const platform = inferPlatform([cwd]);
  const requestedPath = pathKey(cwd, platform);
  const socket = usePluginSocket();
  const authorized = useShellConnectionStatus() !== "auth_required";
  const scope = JSON.stringify([apiBase, cwd, connectionGeneration, authorized]);
  const read = useMemo(() => createResearchPoll(), [scope, socket]);
  const [catalogue, setCatalogue] = useState<{
    scope: string; rows: SessionRow[]; canonicalCwd: string; error: string | null;
  }>();
  const current = catalogue?.scope === scope ? catalogue : undefined;
  const sessions = useMemo(() => current?.rows.filter((row): row is MainAgentSession => {
    if (row.originDeviceId || row.driver && row.driver !== "pi" || !["active", "idle", "streaming", "ended"].includes(row.status)) return false;
    if (typeof row.resWorkflow?.canonicalCwd === "string") return pathKey(row.resWorkflow.canonicalCwd, platform) === current.canonicalCwd;
    return pathKey(row.cwd, platform) === requestedPath || pathKey(row.cwd, platform) === current.canonicalCwd;
  }) ?? [], [current, platform, requestedPath]);
  const sessionInfo = useMemo(() => Object.fromEntries((current?.rows ?? []).map(row => [row.id, row])), [current?.rows]);

  useEffect(() => {
    if (!visible || !authorized) return;
    let disposed = false, queued = false;
    let pending: AbortController | undefined;
    let debounce: number | undefined;
    let canonical = requestedPath;
    let ids = new Set<string>();
    const load = async () => {
      if (disposed || document.hidden || pending) return;
      const controller = new AbortController();
      pending = controller;
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(RESEARCH_READ_TIMEOUT_MS)]);
      try {
        const binding = await read<{ cwd: string; adopted: boolean; sessions?: SessionRow[] }>(
          `${apiBase}/api/res-workflow/connection?cwd=${encodeURIComponent(cwd)}`, { signal });
        if (!binding?.cwd || typeof binding.cwd !== "string" || typeof binding.adopted !== "boolean") throw new Error("工作目录绑定格式无效");
        let rows = binding.sessions;
        // Older hosts return only the directory binding.
        if (rows === undefined) {
          const legacy = await fetchJson<{ data: SessionRow[] } | SessionRow[]>(`${apiBase}/api/sessions`, { signal });
          rows = Array.isArray(legacy) ? legacy : legacy.data;
        }
        if (!Array.isArray(rows) || rows.some(row => !row || typeof row.id !== "string" || typeof row.cwd !== "string")) throw new Error("会话列表格式无效");
        if (disposed || controller.signal.aborted) return;
        canonical = pathKey(binding.cwd, platform);
        ids = new Set(rows.map(row => row.id));
        const next = { scope, canonicalCwd: canonical, rows, error: null };
        setCatalogue(prev => prev?.scope === scope && prev.rows === next.rows && prev.canonicalCwd === next.canonicalCwd && !prev.error ? prev : next);
      } catch (error) {
        if (disposed || controller.signal.aborted) return;
        const refused = error instanceof ApiHttpError && [401, 403, 404].includes(error.status);
        if (refused) ids.clear();
        const message = signal.aborted ? "会话列表读取超时，稍后自动重试。"
          : error instanceof ApiHttpError ? `工作目录未确认（HTTP ${error.status}）`
          : error instanceof Error ? error.message : "请求失败";
        setCatalogue(prev => ({ scope, canonicalCwd: canonical, rows: !refused && prev?.scope === scope ? prev.rows : [], error: message }));
      } finally {
        pending = undefined;
        if (queued) { queued = false; void load(); }
      }
    };
    const changed = (event: MessageEvent) => {
      if (document.hidden || debounce !== undefined || typeof event.data !== "string"
          || !/"session_(added|updated|removed|archived)"/.test(event.data)) return;
      let message: ServerToBrowserMessage;
      try { message = JSON.parse(event.data); } catch { return; }
      if (message.type === "session_added" || message.type === "session_updated") {
        const row = message.type === "session_added" ? message.session : message.updates;
        if (message.type === "session_updated" && !SESSION_FIELDS.some(key => Object.hasOwn(row, key))) return;
        const target = row.resWorkflow?.canonicalCwd ?? row.cwd;
        if (!(message.type === "session_updated" && ids.has(message.sessionId))
          && !(target && [requestedPath, canonical].includes(pathKey(target, platform)))) return;
      } else if ((message.type !== "session_removed" && message.type !== "session_archived") || !ids.has(message.sessionId)) return;
      debounce = window.setTimeout(() => {
        debounce = undefined;
        if (pending) queued = true;
        else void load();
      }, 200);
    };
    const onVisibility = () => {
      if (document.hidden) {
        window.clearTimeout(debounce); debounce = undefined; queued = false; pending?.abort();
      } else if (pending) queued = true;
      else void load();
    };
    void load();
    const interval = window.setInterval(load, socket?.readyState === 1 ? 30_000 : 8_000);
    document.addEventListener("visibilitychange", onVisibility);
    socket?.addEventListener("message", changed);
    return () => {
      disposed = true;
      pending?.abort();
      window.clearInterval(interval);
      window.clearTimeout(debounce);
      document.removeEventListener("visibilitychange", onVisibility);
      socket?.removeEventListener("message", changed);
    };
  }, [apiBase, cwd, scope, requestedPath, platform, visible, authorized, read, socket]);

  const { selectedId, select, available } = managed;
  return { scope, sessionInfo, selectedId: current?.error ? null : selectedId, session: current?.error ? undefined : sessions.find(session => session.id === selectedId), sessions,
    loading: !current || managed.pending, error: current?.error ?? managed.error, select, available: available && !!current && !current.error };
}

function compactModelLabel(model?: string): string {
  if (!model) return "默认模型";
  const slash = model.lastIndexOf("/");
  const base = slash >= 0 ? model.slice(slash + 1) : model;
  return base.replace(/\[\d+m\]/gi, "").trim() || base;
}

export function ResearchMainAgentControls({ controller, cwd, visible, connectionGeneration, refreshSignal, onRebound, accessSlot, metaSlot, planSlot }: {
  controller: ReturnType<typeof useResearchMainAgent>;
  cwd: string;
  visible?: boolean;
  connectionGeneration?: number;
  refreshSignal?: string;
  onRebound?: () => void;
  accessSlot?: ReactNode;
  metaSlot?: ReactNode;
  planSlot?: ReactNode;
}) {
  const apiBase = useApiBase();
  const { selectedId, session, sessions, loading, error, select, available } = controller;
  const [composing, setComposing] = useState(false);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [feedback, setFeedback] = useState<{ error: boolean; message: string } | null>(null);
  const inFlight = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => { setFeedback(null); }, [selectedId]);
  const canSend = Boolean(available && session && session.status !== "ended" && !error && !loading);
  const send = async () => {
    if (!canSend || !session || !draft.trim() || inFlight.current) return;
    const target = session;
    inFlight.current = true;
    setSending(true);
    setFeedback(null);
    try {
      const response = await fetch(`${apiBase}/api/session/${encodeURIComponent(target.id)}/prompt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: `【研究主 Agent 任务 · 先 Plan 后 Work】\n请严格遵循「先 Plan 后 Work」：先调用 research_dispatch（action="plan"）提交或更新结构化执行 Plan（明确任务拆解、分工角色、依赖关系与 Multi-Agent 对应关系），再按 Plan 分派与启动独立 Multi-Agent（Work）、跟踪并核对交付结果后汇总结论。\n\n${draft.trim()}`,
        }),
      });
      const receipt = await response.json().catch(() => ({}));
      if (!response.ok || receipt.success !== true || receipt.transmitted !== true) {
        throw new Error(receipt.error || `投递未确认${response.ok ? "，服务未返回传输回执" : `（HTTP ${response.status}）`}`);
      }
      if (!mounted.current) return;
      setFeedback({ error: false, message: receipt.simulated === true
        ? `模拟发送至「${target.name || target.id}」（未调用模型）。`
        : `已发送给主会话「${target.name || target.id}」。${receipt.warning ? ` ${receipt.warning}` : ""}` });
      setDraft("");
    } catch (error) {
      if (mounted.current) setFeedback({ error: true, message: `发送失败：${error instanceof Error ? error.message : "请求异常"}。草稿已保留。` });
    } finally {
      inFlight.current = false;
      if (mounted.current) setSending(false);
    }
  };

  return <section className="research-main-agent-controls" data-testid="research-main-agent-controls" aria-label="主会话">
    <div className="research-ribbon-primary">
      <div className="research-main-agent-row">
        <label className="research-main-agent-selector"><span>主会话</span>
          <select data-testid="research-main-agent-select" aria-label="选择主会话" value={selectedId ?? ""} disabled={loading || sending || !available} onChange={event => { if (event.target.value) select(event.target.value); }}>
            <option value="" disabled>{loading ? "加载会话中…" : "选择主会话"}</option>
            {selectedId && !session && <option value={selectedId}>已选会话不可用 · {selectedId}</option>}
            {sessions.map(candidate => <option key={candidate.id} value={candidate.id} disabled={candidate.status === "ended"}>{candidate.name || candidate.id}{candidate.status === "ended" ? " · 已结束" : candidate.status === "streaming" ? " · 运行中" : ""}</option>)}
          </select>
        </label>
        {selectedId && <a data-testid="research-main-agent-open" className="research-workspace-action" href={`/session/${encodeURIComponent(selectedId)}`}>打开对话</a>}
        <button type="button" data-testid="research-main-agent-compose" className="research-workspace-action" aria-expanded={composing} onClick={() => setComposing(open => !open)}>发任务</button>
      </div>
      {accessSlot && (
        <>
          <span aria-hidden="true" className="hidden lg:inline-block h-4 w-px bg-[var(--border-subtle)] shrink-0" />
          <div className="flex flex-wrap items-center gap-2 shrink-0">{accessSlot}</div>
        </>
      )}
    </div>
    <div className="research-ribbon-meta">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        <ResearchCharterBindingControls cwd={cwd} sessionId={selectedId} visible={visible} connectionGeneration={connectionGeneration} refreshSignal={refreshSignal} onRebound={onRebound} />
        <p className="research-main-agent-caption !m-0" title={session?.model}>{error ? `状态未同步：${error}` : session?.status === "ended" ? "该会话已结束，请打开对话恢复后发送。" : selectedId && !session ? "当前会话不在活跃列表中，请重选。" : session ? compactModelLabel(session.model) : "选定主会话后可下发任务或打开对话。"}</p>
      </div>
      {metaSlot && (
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">{metaSlot}</div>
      )}
    </div>
    {planSlot}
    {composing && <form className="research-main-agent-composer" onSubmit={event => { event.preventDefault(); void send(); }}>
      <textarea data-testid="research-main-agent-prompt" aria-label="任务描述" rows={3} value={draft} disabled={sending} onChange={event => setDraft(event.target.value)} placeholder="描述目标、输入路径或交付要求…" />
      <button data-testid="research-main-agent-send" type="submit" className="research-workspace-action primary" disabled={!canSend || sending || !draft.trim()}>{sending ? "发送中…" : "发送"}</button>
    </form>}
    {feedback && <p data-testid="research-main-agent-feedback" role={feedback.error ? "alert" : "status"} className={feedback.error ? "research-warning px-3 pb-2 text-xs" : "research-main-agent-caption px-3 pb-2"}>{feedback.message}</p>}
  </section>;
}
