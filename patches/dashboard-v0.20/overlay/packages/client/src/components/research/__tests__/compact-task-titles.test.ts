import { cleanup, fireEvent, render } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { compactSiblingTaskParts, compactSiblingTaskTitles, compactTaskDisplayTitle, extractCompactTaskParts } from "../research-agent-labels.js";
import { ResearchFlowBoard } from "../ResearchFlowBoard.js";
import { buildDisplayCommunications } from "../ResearchCommunicationFeed.js";
import { directSubagents } from "../research-flow-data.js";
import { projectResearch } from "../research-projection.js";
import type { CollaborationSnapshot } from "../use-research-collaboration.js";

afterEach(cleanup);

describe("compact task titles", () => {
  const build = "Plan6 · 只读复核 research/tasks/NASICON-Fig1-v13/build.py 的 PDF 裁剪与导出风险，不改不联网，简短建议。anti-defensive-writing humanizer.";
  const figure = "Plan6 · 只读 1-NASICON/5-paper/figures_new_84/fig1/v13 及其对应说明，核对静态几何核心控制机制的证据和缺口，短答，禁止写入、外发，勿看 research/tasks 下同名...";
  const review = "Plan7 · 独立只读复核 fig1/v14 及对应回复图注和底表，对照 fig1/审稿意见01.md、Nature/Science 标准，侧重物理与创新性 等";
  const generation = "Plan8 · 第015代可变L2独立核验，单一不可分 等";
  const energy = "Read-only inspection of research/tasks/10_audit/check_energy.py for convergence drift, do not modify files";

  it("keeps Plan codes and compact actions on both communication endpoints and raw labels for hover", () => {
    const sessionTitles = { a: build.replace("Plan6", "Plan1.1"), b: figure.replace("Plan6", "Plan1.2"), c: review.replace("Plan7", "Plan1.3") };
    const rows = buildDisplayCommunications(["a", "b"].map(from => ({
      id: from, from, to: "c", kind: "reply", summary: "复核结果", createdAt: "2026-12-01T00:00:00Z",
    })), { sessionTitles });
    expect(rows.map(row => row.fromLabel)).toEqual(["Plan1.1 · PDF 裁剪与导出风险", "Plan1.2 · 核对静态几何核心控制机制"]);
    expect(rows[0]).toMatchObject({ fromFullLabel: sessionTitles.a, toFullLabel: sessionTitles.c, toLabel: "Plan1.3 · 物理与创新性" });
  });

  it("uses observed task provenance when the prompt is empty and gives the prompt precedence", () => {
    const observed = { kind: "native-subagent", sessionId: "main", role: "reviewer", status: "running",
      source: "observation", provenance: { task: build } } as const;
    const nodes = directSubagents(null, [
      { ...observed, id: "a", prompt: "", evidence: [] },
      { ...observed, id: "b", prompt: figure, evidence: [] },
    ], undefined, "main");
    expect(nodes).toMatchObject([
      { title: "PDF 裁剪与导出风险", detail: build },
      { title: "核对静态几何核心控制机制", detail: figure },
    ]);
  });

  it.each([
    [build, "PDF 裁剪与导出风险", "build.py"],
    [figure, "核对静态几何核心控制机制", "fig1/v13"],
    [review, "物理与创新性", "fig1/v14"],
    [generation, "可变L2独立核验", undefined],
    [energy, "convergence drift", "check_energy.py"],
  ] as const)("separates the action from the primary target in %s", (raw, title, target) => {
    expect(compactTaskDisplayTitle(raw)).toBe(title);
    expect(extractCompactTaskParts(raw)).toEqual({ title, target });
  });

  it("falls back to the target only for a path-only task", () => {
    expect(compactTaskDisplayTitle("Plan6.2: Read-only inspection of /tmp/project/src/export.ts，勿看其他文件；humanizer")).toBe("src/export.ts");
    expect(compactTaskDisplayTitle("Read-only inspection of /tmp/project/src/export.ts")).toBe("src/export.ts");
    expect(extractCompactTaskParts("只看 fig1/v13 及其对应说明")).toEqual({ title: "fig1/v13", target: "fig1/v13" });
    expect(extractCompactTaskParts("Task: Read-only audit of export.ts for data loss; no edits")).toEqual({ title: "data loss", target: "export.ts" });
    expect(extractCompactTaskParts("Read-only review of src/a.ts, check imports")).toEqual({ title: "check imports", target: "a.ts" });
    expect(extractCompactTaskParts("请复核 src/export.ts 的导出风险")).toEqual({ title: "复核导出风险", target: "export.ts" });
  });

  it("keeps short topics intact, strips stacked instructions and handles empty input", () => {
    expect(compactTaskDisplayTitle("任务：请你帮我严格独立仅只读审计 S20 电荷平衡，简短汇报，控制字数")).toBe("S20 电荷平衡");
    expect(compactTaskDisplayTitle("Plan3.4—只读侦察 S12 势能面异常；不改文件；仅输出结论")).toBe("S12 势能面异常");
    expect(compactTaskDisplayTitle("只读排查片段边界，不修改代码，输出不超过 80 字")).toBe("片段边界");
    expect(extractCompactTaskParts("  \n ")).toEqual({ title: "" });
    expect(extractCompactTaskParts("Task: 只读，短答，勿看 src/other.ts")).toEqual({ title: "" });
    expect(extractCompactTaskParts("对比 S20/S12 电荷差异")).toEqual({ title: "对比 S20/S12 电荷差异" });
  });

  it("distinguishes identical actions by file and identical files by action", () => {
    const first = "只读复核 plots/fig1.py 的裁剪风险";
    const second = first.replace("fig1", "fig2");
    expect([...compactSiblingTaskTitles([first, second]).values()]).toEqual(["裁剪风险 · fig1.py", "裁剪风险 · fig2.py"]);
    expect(extractCompactTaskParts(first, [second])).toEqual({ title: "裁剪风险 · fig1.py", target: "fig1.py" });
    expect([...compactSiblingTaskTitles([first, first.replace("裁剪风险", "导出格式")]).values()]).toEqual(["裁剪风险", "导出格式"]);
    expect([...compactSiblingTaskTitles(["a/build.py 的裁剪风险", "b/build.py 的裁剪风险"]).values()])
      .toEqual(["裁剪风险 · a/build.py", "裁剪风险 · b/build.py"]);
  });

  it("compares long clauses before capping them at word boundaries", () => {
    const prefix = "Check the convergence of the complete simulation for ";
    expect(compactTaskDisplayTitle(prefix + "drift")).toBe("Check the convergence");
    expect([...compactSiblingTaskTitles([prefix + "drift", prefix + "noise"]).values()]).toEqual(["drift", "noise"]);
    expect(compactTaskDisplayTitle("已有端点可比性盘点与历史实验测量条件的详细复核")).toBe("已有端点可比性盘点");
  });

  it("keeps separate runs unique even for identical prompts", () => {
    const labels = compactSiblingTaskParts([build, build, build]).map(part => part.title);
    expect(new Set(labels).size).toBe(3);
    expect(labels.every(label => label.startsWith("PDF 裁剪与导出风险"))).toBe(true);
  });

  const observed = { kind: "native-subagent", sessionId: "main", role: "reviewer", status: "completed",
    source: "observation", evidence: [] } as const;
  const goal = "核对 0188 回信中的 107 个候选";
  const inspection = "Task: Read-only inspection. Do not modify files or run state-changing commands.\n";
  const reviewHeader = inspection
    + "Review the diff and these files for correctness, edge cases, regressions, and scientific or contract consistency.\n"
    + "Return concise findings with file:line references.\n";

  it("reads quoted review targets after the fanout header and numbers truncated terminal rows", () => {
    const prompt = reviewHeader + '"src/plots/build.py"\n"src/export.ts"';
    expect(extractCompactTaskParts(prompt)).toEqual({ title: "plots/build.py", target: "plots/build.py" });
    expect(compactTaskDisplayTitle(inspection + goal)).toBe(goal);
    const rows = Array.from({ length: 13 }, (_, i) => ({
      ...observed, id: String(i), prompt: prompt.slice(0, 240), evidence: [],
    }));
    expect(directSubagents(null, rows, undefined, "main").map(node => node.title))
      .toEqual(rows.map((_, i) => `代码审查 #${i + 1}`));
  });

  const revive = "You are reviving a previous subagent conversation.\n\nOriginal run: r1\nOriginal agent: reviewer\n"
    + "Original session file: /tmp/session.jsonl\n\nUse the stored session context as background. "
    + "Answer the orchestrator's follow-up below. Do not assume the original child session is still running.";

  it.each([
    ["You are reviving a previous subagent session ... Task: " + goal, goal],
    ["You are reviving a previous subagent.", "续跑子任务"],
    ["You are reviving a previous", "续跑子任务"],
    ["You are resuming a session. Original task: 旧任务\nNew instruction: " + goal, goal],
    [revive.slice(0, 240), "续跑子任务"],
    [revive + "\n\nFollow-up:\n" + goal, goal],
    ["You are continuing a previous conversation. Original task: " + goal, goal],
    ["You are resuming a session. " + goal, goal],
    ["Continue the previous task, " + goal, goal],
    ["任务：你正在恢复之前的子代理会话。新指令：" + goal, goal],
    ["继续上一次的子任务，" + goal, goal],
  ])("unwraps continuation prompts before taking the first sentence of %s", (raw, title) => {
    expect(extractCompactTaskParts(raw)).toEqual({ title });
  });

  it("numbers duplicate roles without colliding with an explicit number", () => {
    const titles = ["代码审查", "代码审查", "代码审查 #1"];
    expect(compactSiblingTaskParts(titles).map(part => part.title)).toEqual(["代码审查 #2", "代码审查 #3", "代码审查 #1"]);
    expect([...compactSiblingTaskTitles(["· 2", "3", "只读"]).values()]).toEqual(["子任务 #1", "子任务 #2", "子任务 #3"]);
    expect(compactTaskDisplayTitle("· 2")).toBe("子任务");
  });

  it.each([
    { task: goal }, { title: goal }, { summary: goal }, { label: goal }, { description: goal },
    { resultSummary: goal }, { lastMessage: goal }, { provenance: { task: goal } },
    { provenance: { prompt: goal } }, { provenance: { summary: goal } },
    { prompt: "只读，短答", output: goal }, { prompt: "reviewer", recentOutput: ["error: none", goal] },
    { prompt: revive, summary: goal }, { prompt: "· 2", task: goal },
    { prompt: "记录 | 2", task: goal },
  ])("uses available observed text before falling back to the role in %j", fields => {
    const row = { ...observed, id: "run", ...fields, evidence: [] };
    expect(directSubagents(null, [row], undefined, "main")[0]?.title).toBe(goal);
  });

  it("uses evidence paths and only looks up titles of child sessions", () => {
    const rows = [
      { ...observed, id: "a", childSessionId: "child", evidence: [] },
      { ...observed, id: "b", sessionId: "linked", parentExecutionId: "session-main", evidence: [] },
      { ...observed, id: "c", evidence: ["results/plot.py"] },
      { ...observed, id: "d", evidence: [] },
    ];
    const titles = { main: "主会话标题", child: goal, linked: "导出图表" };
    expect(directSubagents(null, rows, undefined, "main", undefined, titles).map(node => node.title).sort())
      .toEqual([goal, "导出图表", "results/plot.py", "代码审查"].sort());
  });

  it("removes shared paths and phrases within subsets, preserving raw keys and order", () => {
    const siblings = [
      build, build.replace("PDF 裁剪与导出风险", "SVG 字体嵌入"),
      "只读审阅 采样结果核对：端态能量", "只读检查 采样结果核对：晶格参数", figure,
    ] as const;
    const labels = compactSiblingTaskTitles(siblings);
    expect([...labels.keys()]).toEqual(siblings);
    expect([...labels.values()]).toEqual(["PDF 裁剪与导出风险", "SVG 字体嵌入", "端态能量", "晶格参数", compactTaskDisplayTitle(figure)]);
    expect(compactTaskDisplayTitle(build, siblings.slice(1))).toBe("PDF 裁剪与导出风险");
  });

  it("keeps distinct filenames and meaningful tails even when the text shares part of a word", () => {
    expect([...compactSiblingTaskTitles(["Read-only src/a/report.py", "Read-only src/a/render.py"]).values()])
      .toEqual(["report.py", "render.py"]);
    expect([...compactSiblingTaskTitles(["Check evidence Alpha", "Check evidence Beta"]).values()]).toEqual(["Alpha", "Beta"]);
    expect([...compactSiblingTaskTitles(["复核静态几何证据", "复核静态几何缺口"]).values()]).toEqual(["证据", "缺口"]);
    expect([...compactSiblingTaskTitles(["复核电荷平衡", "复核电子结构"]).values()]).toEqual(["电荷平衡", "电子结构"]);
    expect([...compactSiblingTaskTitles([generation, generation.replace("015", "016")]).values()])
      .toEqual(["第015代可变L2独立核验", "第016代可变L2独立核验"]);
    expect([...compactSiblingTaskTitles(["历史任务 1", "历史任务 12"]).values()]).toEqual(["历史任务 1", "历史任务 12"]);
    expect(compactTaskDisplayTitle("复核", ["复核", "复核日志"])).toBe("复核");
    expect(compactTaskDisplayTitle("")).toBe("");
  });

  it("preserves the complete distinguishing number in larger groups and cleans plan summaries", () => {
    const runs = Array.from({ length: 48 }, (_, i) => `只读检查 核实证据：第${i + 1}项文献结论`);
    const labels = [...compactSiblingTaskTitles(runs).values()];
    expect(new Set(labels).size).toBe(48);
    expect(labels.every((label, i) => label.includes(String(i + 1)))).toBe(true);
    expect(compactTaskDisplayTitle("Plan1 · 只读检查文件，不改不联网，简短建议 等")).toBe("文件");
  });

  it("renders actions and separate targets while preserving exact multiline task scopes", () => {
    const prompt = build + "\n  **原文**  ";
    const snapshot: CollaborationSnapshot = {
      schema: "pi-research-collaboration.v1", cwd: "/project", adopted: true, revision: 1,
      currentMainSessionId: "main", currentTenureId: "current",
      limits: { maxMultiAgents: 4, maxSubagents: 3 }, limitMaximums: { maxMultiAgents: 8, maxSubagents: 8 },
      tenures: [{ id: "current", ordinal: 1, status: "current", mainSessionId: "main",
        startedAt: "2026-12-01T00:00:00Z", sessionIds: ["main"], snapshots: {} }],
      plans: [{ id: "wave", tenureId: "current", parentSessionId: "main", tasks: [
        { id: "audit", task: energy, sessionId: "audit-session", role: "reviewer", status: "running" },
      ] }],
      nativeQueue: [{ id: "sub", parentSessionId: "main", task: prompt, status: "running" }],
    };
    const projection = projectResearch({ state: null, attempts: [], events: [], receipt: null });
    const { container } = render(createElement(ResearchFlowBoard, {
      snapshot, projection, sessionTitles: { "audit-session": "convergence drift" }, onOpenSession: () => {},
    }));
    const task = container.querySelector('article[data-kind="multi"]')!;
    const button = task.querySelector(".flow-card-title")!;
    expect(button.textContent).toBe("convergence drift");
    expect(button.getAttribute("title")).toBe(energy);
    expect(task.querySelector("code")?.textContent).toBe("check_energy.py");
    fireEvent.click(button);
    const dialog = container.querySelector('[role="dialog"]')!;
    expect(dialog.querySelector("h2")?.textContent).toBe("convergence drift");
    expect(dialog.querySelector("h2")?.title).toBe(energy);
    expect(dialog.querySelector("code")?.textContent).toBe("check_energy.py");
    expect(dialog.querySelector("details summary")?.textContent).toBe("任务范围说明");
    expect(dialog.querySelector("details p")?.textContent).toBe(energy);
    fireEvent.keyDown(dialog, { key: "Escape" });
    fireEvent.click(container.querySelector(".flow-capsule")!);
    const rail = container.querySelector(".flow-sub-row")!;
    expect(rail.querySelector("strong")?.textContent).toBe("PDF 裁剪与导出风险");
    expect(rail.querySelector("code")?.textContent).toBe("build.py");
    expect(rail.querySelector("summary")?.title).toBe(prompt);
    expect(rail.querySelector(":scope > details > summary")?.textContent).toBe("原始任务范围");
    expect(rail.querySelector(":scope > details > p")?.textContent).toBe(prompt);
  });
});
