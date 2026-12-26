import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ResearchFlowBoard } from "../ResearchFlowBoard.js";
import { ResearchExecutionPanels } from "../ResearchExecutionPanels.js";
import { projectResearch, type ResearchExecution, type ResearchProjection } from "../research-projection.js";
import type { CollaborationSnapshot, SupervisionSnapshot } from "../use-research-collaboration.js";

afterEach(() => cleanup());

function baseSupervision(overrides: Partial<SupervisionSnapshot>): SupervisionSnapshot {
  return {
    enabled: true,
    bindingPending: false,
    catchupPending: false,
    tenureId: "t1",
    mainSessionId: "main",
    supervisorSessionId: "sup",
    status: "hibernated",
    activeGoalHermes: false,
    lastEventAt: "2026-12-25T07:00:00Z",
    lastCheckAt: "2026-12-25T07:05:00Z",
    lastHibernatedAt: "2026-12-25T07:10:00Z",
    nextExternalCheckAt: null,
    externalWaitReason: null,
    stallRounds: 0,
    fused: false,
    fusedReason: null,
    diagnosis: { category: "ON_TRACK", summary: "各实验任务正常推进，监督已进入冷休眠。", evidence: [], updatedAt: "2026-12-25T07:05:00Z" },
    historyCount: 2,
    ...overrides,
  } as SupervisionSnapshot;
}

function makeSnapshot(supervision: SupervisionSnapshot): CollaborationSnapshot {
  return {
    schema: "pi-research-collaboration.v1", cwd: "/project", adopted: true, revision: 1,
    currentMainSessionId: "main", currentTenureId: "t1",
    limits: { maxMultiAgents: 4, maxSubagents: 3 }, limitMaximums: { maxMultiAgents: 8, maxSubagents: 32 },
    tenures: [{
      id: "t1", ordinal: 1, status: "current", mainSessionId: "main", startedAt: "2026-12-25T00:00:00Z",
      sessionIds: ["main", "sup"], snapshots: {
        main: { title: "主控", role: "main", model: "provider/lead-model" },
        sup: { title: "主线监督", role: "research-mainline-supervisor", model: "provider/sup-model" },
      },
    }],
    plans: [], nativeQueue: [],
    blackboard: { entries: [], counts: { total: 0, conclusion: 0, finding: 0, deadEnd: 0, artifact: 0, openQuestion: 0 }, updatedAt: "2026-12-25T07:00:00Z" },
    communications: [],
    supervision,
  } as unknown as CollaborationSnapshot;
}

function renderBoardWith(supervision: SupervisionSnapshot) {
  const projection = { ...projectResearch({ state: null, attempts: [], events: [], receipt: null }), executions: [] };
  return render(
    <ResearchFlowBoard snapshot={makeSnapshot(supervision)} projection={projection} sessionTitles={{}}
      onOpenSession={vi.fn()} onOpenFile={vi.fn()} />,
  );
}

describe("supervision external-wait status is not mislabeled as stall or plain hibernation", () => {
  it("hibernated supervisor in RESOURCE_EXTERNAL_WAIT shows waiting-external label and no stall chip", () => {
    renderBoardWith(baseSupervision({
      status: "hibernated", stallRounds: 1,
      externalWaitReason: "等待 HPC 外部计算回执",
      diagnosis: { category: "RESOURCE_EXTERNAL_WAIT", summary: "正在等待 HPC 外部计算回执，不把正常外部等待判成停滞。", evidence: [], updatedAt: "2026-12-25T07:05:00Z" },
    }));
    const strip = screen.getByRole("note", { name: "主线监督状态" });
    expect(strip.textContent).toContain("等待外部计算");
    expect(strip.textContent).not.toContain("冷休眠");
    expect(strip.textContent).not.toContain("停滞 1 轮");
    expect(strip.textContent).not.toMatch(/停滞 \d+ 轮/);

    const supCard = document.querySelector('article[data-kind="supervisor"]') as HTMLElement;
    expect(supCard).toBeTruthy();
    expect(supCard.dataset.status).toBe("hibernated");
    expect(supCard.textContent).toContain("等待外部计算");
    expect(supCard.textContent).not.toContain("冷休眠");

    // Detail dialog shows non-stall explanation for stall rounds
    fireEvent.click(supCard.querySelector(".flow-card-title") as HTMLButtonElement);
    const dialog = screen.getByRole("dialog", { name: /主线监督/ });
    expect(dialog.textContent).toContain("不计（外部等待中）");
    expect(dialog.textContent).toContain("连续停滞");
  });

  it("waiting_external supervisor with nonzero stallRounds does not display a stall chip", () => {
    renderBoardWith(baseSupervision({
      status: "waiting_external", stallRounds: 3, externalWaitReason: "等待外部 PBS 回执",
      diagnosis: null,
    } as Partial<SupervisionSnapshot>));
    const strip = screen.getByRole("note", { name: "主线监督状态" });
    expect(strip.textContent).toContain("等待外部计算");
    expect(strip.textContent).not.toContain("停滞 3 轮");
  });

  it("ordinary ON_TRACK hibernation still renders hibernated label (regression guard)", () => {
    renderBoardWith(baseSupervision({ status: "hibernated", stallRounds: 0 }));
    const strip = screen.getByRole("note", { name: "主线监督状态" });
    expect(strip.textContent).toContain("冷休眠");
    expect(strip.textContent).not.toContain("等待外部计算");
  });
});

describe("execution list renders compact model label with full model in title", () => {
  it("shortens provider prefix and [1m] suffix in execution rows while keeping full model on hover", () => {
    const row: ResearchExecution = {
      id: "exec-1", kind: "pi-session", sessionId: "s-child", status: "completed", source: "observation",
      role: "research-numerics", observedModel: "cliproxy/OC-deepseek-v4.1-flash[1m]",
      evidence: [], stage: "2-experiment",
    } as unknown as ResearchExecution;
    const projection: ResearchProjection = {
      ...projectResearch({ state: null, attempts: [], events: [], receipt: null }),
      executions: [row],
    };
    render(<ResearchExecutionPanels projection={projection} stage={null} includeUnstaged={false} stale={false} onAgent={vi.fn()} />);
    const item = screen.getByTestId("research-execution");
    expect(item.textContent).toContain("OC-deepseek-v4.1-flash");
    expect(item.textContent).not.toContain("cliproxy/");
    expect(item.textContent).not.toContain("[1m]");
    expect(within(item).getByTitle("cliproxy/OC-deepseek-v4.1-flash[1m]")).toBeTruthy();
  });
});
