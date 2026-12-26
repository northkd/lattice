import { Popover } from "@blackbelt-technology/pi-dashboard-client-utils/Popover";
import { useEffect, useId, useRef, useState } from "react";
import { useApiBase } from "../../lib/api/api-context.js";

export interface HostResourcesSnapshot {
  sampledAt?: string;
  cpuCount: number;
  cpuUsedPercent: number | null;
  loadAvg1m?: number | null;
  memoryTotal: number;
  memoryAvailable: number;
  memoryUsed: number;
  memoryUsedPercent: number;
}

interface FallbackHealthStats {
  loadAvg1m: number | null;
  rssBytes: number;
}

const POLL_INTERVAL_MS = 3000;
const FALLBACK_PROBE_MS = 15000;
const SAMPLE_COUNT = 24;

function formatGiB(bytes: number, trimWhole = false): string {
  const gib = bytes / (1024 ** 3);
  if (trimWhole) {
    const rounded = Number(gib.toFixed(1));
    return `${rounded}G`;
  }
  return gib.toFixed(1);
}

function formatCompactBytes(bytes: number): string {
  const gib = bytes / (1024 ** 3);
  if (gib >= 1) return `${gib.toFixed(1)}G`;
  return `${Math.round(bytes / (1024 ** 2))}M`;
}

function toneForPercent(percent: number | null, normalToken: string): string {
  if (percent === null) return normalToken;
  if (percent >= 90) return "var(--accent-red)";
  if (percent >= 75) return "var(--accent-orange)";
  return normalToken;
}

function appendSample(history: number[], value: number | null) {
  if (value === null) return history;
  // Extend the first reading to the left without inventing fluctuations.
  return history.length ? [...history.slice(1), value] : Array<number>(SAMPLE_COUNT).fill(value);
}

function Sparkline({ samples, tone }: { samples: number[]; tone: string }) {
  const id = useId();
  const points = samples.map((v, i) => `${i * 3},${17 - Math.max(0, Math.min(100, v)) * 0.16}`).join(" ");
  return (
    <svg aria-hidden="true" viewBox="0 0 69 18" preserveAspectRatio="none" className="session-nav-resource-track">
      {points && <>
        <defs>
          <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
            <stop stopColor={tone} stopOpacity="0.28" />
            <stop offset="1" stopColor={tone} stopOpacity="0.02" />
          </linearGradient>
        </defs>
        <polygon points={`0,18 ${points} 69,18`} fill={`url(#${id})`} />
        <polyline points={points} fill="none" stroke={tone} strokeWidth="1.5" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
      </>}
    </svg>
  );
}

export function HostResourcesBar({ enabled = false }: { enabled?: boolean }) {
  const apiBase = useApiBase();
  const [resources, setResources] = useState<HostResourcesSnapshot | null>(null);
  const [fallback, setFallback] = useState<FallbackHealthStats | null>(null);
  const [history, setHistory] = useState<{ cpu: number[]; mem: number[] }>({ cpu: [], mem: [] });
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const panelId = useId();
  const notFoundAtRef = useRef<number>(0);

  useEffect(() => {
    if (!enabled) return;

    setHistory({ cpu: [], mem: [] });
    notFoundAtRef.current = 0;
    let cancelled = false;
    let activeAbort: AbortController | null = null;
    let followUpTimer: number | undefined;

    const sampleOnce = async (allowCpuRetry: boolean) => {
      if (cancelled || document.hidden) return;
      activeAbort?.abort();
      const controller = new AbortController();
      activeAbort = controller;

      const now = Date.now();
      const probingFallback = notFoundAtRef.current > 0 && now - notFoundAtRef.current < FALLBACK_PROBE_MS;

      if (!probingFallback) {
        try {
          const response = await fetch(`${apiBase}/api/host/resources`, { signal: controller.signal });
          if (response.ok) {
            const json = await response.json().catch(() => null);
            const raw = (json && typeof json === "object" && "data" in json ? json.data : json) as Partial<HostResourcesSnapshot> | null;
            if (!cancelled && raw && typeof raw.memoryTotal === "number" && typeof raw.memoryAvailable === "number") {
              notFoundAtRef.current = 0;
              const memoryUsed = typeof raw.memoryUsed === "number"
                ? raw.memoryUsed
                : Math.max(0, raw.memoryTotal - raw.memoryAvailable);
              const memoryUsedPercent = typeof raw.memoryUsedPercent === "number"
                ? raw.memoryUsedPercent
                : raw.memoryTotal > 0 ? Math.round((memoryUsed / raw.memoryTotal) * 100) : 0;
              const cpuUsedPercent = typeof raw.cpuUsedPercent === "number" ? raw.cpuUsedPercent : null;
              setFallback(null);
              setResources({
                sampledAt: raw.sampledAt ?? new Date().toISOString(),
                cpuCount: typeof raw.cpuCount === "number" ? raw.cpuCount : 1,
                cpuUsedPercent,
                loadAvg1m: typeof raw.loadAvg1m === "number" ? raw.loadAvg1m : null,
                memoryTotal: raw.memoryTotal,
                memoryAvailable: raw.memoryAvailable,
                memoryUsed,
                memoryUsedPercent,
              });
              setHistory(prev => ({
                cpu: appendSample(prev.cpu, cpuUsedPercent),
                mem: appendSample(prev.mem, memoryUsedPercent),
              }));
              if (allowCpuRetry && cpuUsedPercent === null) {
                window.clearTimeout(followUpTimer);
                followUpTimer = window.setTimeout(() => { void sampleOnce(false); }, 1000);
              }
              return;
            }
          }
          if (response.status === 404) {
            notFoundAtRef.current = Date.now();
          } else {
            return;
          }
        } catch {
          return;
        }
      }

      // Route returned 404 (server not restarted yet): fall back to /api/health
      try {
        const healthResponse = await fetch(`${apiBase}/api/health`, { signal: controller.signal });
        if (!healthResponse.ok) return;
        const health = await healthResponse.json().catch(() => null) as {
          server?: { rss?: number };
          agents?: Array<{ loadAvg1m?: number }>;
        } | null;
        if (cancelled || !health) return;
        const rssBytes = typeof health.server?.rss === "number" ? health.server.rss : 0;
        const loadAvg1m = typeof health.agents?.[0]?.loadAvg1m === "number" ? health.agents[0].loadAvg1m : null;
        if (rssBytes > 0 || loadAvg1m !== null) {
          setResources(null);
          setFallback({ loadAvg1m, rssBytes });
        }
      } catch {
        /* Keep UI quiet offline or on abort. */
      }
    };

    void sampleOnce(true);
    const interval = window.setInterval(() => {
      if (!document.hidden) void sampleOnce(false);
    }, POLL_INTERVAL_MS);
    const onVisibility = () => {
      if (!document.hidden) void sampleOnce(false);
    };
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      cancelled = true;
      window.clearInterval(interval);
      window.clearTimeout(followUpTimer);
      activeAbort?.abort();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [apiBase, enabled]);

  const cpuPct = resources?.cpuUsedPercent ?? null;
  const memPct = resources?.memoryUsedPercent ?? null;
  const cpuTitle = resources
    ? `${resources.cpuCount} cores${resources.loadAvg1m != null ? ` · load ${resources.loadAvg1m}` : ""}`
    : fallback
      ? "重启 dashboard 服务后显示完整宿主机 CPU/内存"
      : "宿主机 CPU 使用率";
  const memTitle = resources
    ? `已用 ${formatGiB(resources.memoryUsed)} GiB · 可用 ${formatGiB(resources.memoryAvailable)} GiB / 总计 ${formatGiB(resources.memoryTotal)} GiB`
    : fallback
      ? "重启 dashboard 服务后显示完整宿主机 CPU/内存"
      : "宿主机内存使用情况";

  const sampledAt = resources?.sampledAt;
  return (
    <>
      <button
        type="button"
        className="session-nav-host-resources"
        data-testid="sidebar-host-resources"
        aria-label="Host CPU and memory usage"
        aria-haspopup="dialog"
        aria-expanded={!!anchor}
        aria-controls={anchor ? panelId : undefined}
        onClick={event => setAnchor(anchor ? null : event.currentTarget)}
      >
        <span className="session-nav-resource-row" title={cpuTitle}>
          <span>{fallback ? "LOAD" : "CPU"}</span>
          <Sparkline samples={resources ? history.cpu : []} tone={toneForPercent(cpuPct, "var(--accent-primary)")} />
          <span className="font-mono tabular-nums" data-testid="sidebar-host-cpu">
            {cpuPct !== null ? `${cpuPct}%` : fallback?.loadAvg1m ?? "—"}
          </span>
        </span>
        <span className="session-nav-resource-row" title={memTitle}>
          <span>MEM</span>
          <Sparkline samples={resources ? history.mem : []} tone={toneForPercent(memPct, "var(--accent-green)")} />
          <span className="font-mono tabular-nums" data-testid="sidebar-host-mem">
            {resources
              ? `${formatGiB(resources.memoryUsed)}/${formatGiB(resources.memoryTotal, true)} · ${memPct}%`
              : fallback && fallback.rssBytes > 0 ? `RSS ${formatCompactBytes(fallback.rssBytes)}` : "—"}
          </span>
        </span>
      </button>
      {anchor && (
        <Popover anchorEl={anchor} onDismiss={() => setAnchor(null)}>
          <section id={panelId} aria-label="宿主机资源" className="session-nav-telemetry">
            <h3>宿主机资源</h3>
            {resources ? (
              <dl>
                <dt>CPU 核心</dt><dd>{resources.cpuCount}</dd>
                <dt>1 分钟平均负载</dt><dd>{resources.loadAvg1m ?? "—"}</dd>
                <dt>已用内存</dt><dd>{formatGiB(resources.memoryUsed)} GiB</dd>
                <dt>可用内存</dt><dd>{formatGiB(resources.memoryAvailable)} GiB</dd>
                <dt>总内存</dt><dd>{formatGiB(resources.memoryTotal)} GiB</dd>
                <dt>采样时间</dt>
                <dd><time dateTime={sampledAt}>{sampledAt && new Date(sampledAt).toLocaleString()}</time></dd>
              </dl>
            ) : (
              <p>{fallback ? cpuTitle : "等待宿主机采样…"}</p>
            )}
          </section>
        </Popover>
      )}
    </>
  );
}
