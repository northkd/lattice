/**
 * ComposerDock split drawer: the session plan slot beside the lanes (plan left,
 * lanes right), one shared Hide handle and one summary bar for both panels.
 * See change: split-composer-plan-and-processes.
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DOCK_COLLAPSED_KEY_PREFIX } from "../../../lib/util/dock-collapsed.js";
import { CommandInput } from "../CommandInput.js";
import { DockHarness, installFrameAndResizeObserver, makeColumn, makeSession, proc, renderDock } from "./dock-harness.js";

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

const dock = () => screen.getByTestId("composer-dock");
const region = () => screen.getByTestId("composer-dock-scroll");
const bar = () => screen.getByTestId("composer-dock-bar");
const planSlot = <div data-testid="fake-plan">计划 正在重绘主图和扩展图</div>;
const segments = () => Array.from(dock().querySelectorAll("[data-dock-bar-segment]")).map((e) => e.textContent);

describe("split plan + lanes drawer", () => {
  it("aligns the plan and processes with the input in one borderless column", () => {
    render(
      <div className="flex flex-col">
        <DockHarness session={makeSession({ processes: [proc(1)] })} planSlot={planSlot} planSummary="计划 1/3" />
        <CommandInput commands={[]} onSend={vi.fn()} />
      </div>,
    );
    fireEvent.click(screen.getByTestId("composer-dock-hide"));
    const column = ["mx-auto", "w-[calc(100%-1.5rem)]", "sm:w-[calc(100%-2rem)]"];
    for (const row of [dock(), screen.getByTestId("composer-root")]) {
      expect(Array.from(row.classList)).toEqual(expect.arrayContaining(column));
      expect(row.className).not.toContain("max-w-");
      expect(row.className).not.toMatch(/(?:^|\s)(?:border\b|shadow-|bg-|(?:sm:)?px-)/);
    }
    expect(parseFloat(dock().style.paddingBottom) + parseFloat(dock().style.marginBottom)).toBe(0);
    expect(bar().className).not.toContain("px-");
    expect(screen.getByTestId("composer-root").classList.contains("pt-1.5")).toBe(true);
    expect(screen.getByTestId("composer-root").classList.contains("max-h-[40%]")).toBe(true);
    const card = screen.getByTestId("composer-card");
    expect(Array.from(card.classList)).toEqual(expect.arrayContaining([
      "w-full", "border", "rounded-[15px]", "bg-[var(--bg-tertiary)]", "shadow-sm", "focus-within:border-[var(--accent)]",
    ]));
    expect(card.contains(screen.getByTestId("composer-input-row"))).toBe(true);
  });

  it("renders the plan slot in a left column beside the lanes in one two-column grid", () => {
    renderDock({ session: makeSession({ processes: [proc(1)] }), planSlot, planSummary: "计划 正在重绘主图和扩展图 1/3" });
    const split = dock().querySelector("[data-split]");
    expect(split).toBeTruthy();
    expect(split?.className).toContain("grid-cols-2");
    const planColumn = screen.getByTestId("composer-dock-plan");
    expect(planColumn.contains(screen.getByTestId("fake-plan"))).toBe(true);
    expect(planColumn.className).toContain("[&_.claude-plan-strip]:border-t-0");
    const lane = screen.getByTestId("composer-dock-lane-processes");
    expect(split?.contains(lane)).toBe(true);
    expect(planColumn.contains(lane)).toBe(false);
  });

  it("caps the Processes body to four rows in split mode", () => {
    renderDock({ session: makeSession({ processes: [proc(1), proc(2), proc(3), proc(4), proc(5)] }), planSlot });
    fireEvent.click(dock().querySelector('[data-dock-toggle="processes"]') as HTMLElement);
    const body = screen.getByTestId("composer-dock-processes-body");
    expect(body.parentElement?.className).toContain("max-h-[134px]");
  });

  it("leaves the Processes body at its default cap without a plan slot", () => {
    renderDock({ session: makeSession({ processes: [proc(1)] }) });
    fireEvent.click(dock().querySelector('[data-dock-toggle="processes"]') as HTMLElement);
    const body = screen.getByTestId("composer-dock-processes-body");
    expect(body.parentElement?.className).toContain("max-h-[200px]");
  });

  it("Hide folds both columns into one bar with the plan summary first; clicking the bar expands both", () => {
    renderDock({ session: makeSession({ processes: [proc(1)] }), planSlot, planSummary: "计划 正在重绘主图和扩展图 1/3" });
    fireEvent.click(screen.getByTestId("composer-dock-hide"));
    expect(region().hasAttribute("hidden")).toBe(true);
    expect(segments()).toEqual(["计划 正在重绘主图和扩展图 1/3", "1 background process"]);
    expect(bar().getAttribute("aria-label")).toContain("计划 正在重绘主图和扩展图 1/3");
    fireEvent.click(bar());
    expect(region().hasAttribute("hidden")).toBe(false);
    expect(screen.getByTestId("fake-plan")).toBeTruthy();
    expect(dock().querySelector("[data-split]")).toBeTruthy();
  });

  it("renders no plan column and no split when the slot has no visible content", () => {
    renderDock({ session: makeSession({ processes: [proc(1)] }), planSlot: null, planSummary: "计划 1/3" });
    expect(dock().querySelector("[data-split]")).toBeNull();
    expect(screen.getByTestId("composer-dock-plan").hasAttribute("hidden")).toBe(true);
    expect(screen.getByTestId("composer-dock-lane-processes")).toBeTruthy();
  });

  it("a plan with no lanes still renders the plan, without a Hide handle", () => {
    renderDock({ session: makeSession(), planSlot });
    expect(dock().hasAttribute("hidden")).toBe(false);
    expect(screen.getByTestId("fake-plan")).toBeTruthy();
    expect(screen.queryByTestId("composer-dock-hide")).toBeNull();
  });

  it("stacks the plan above the compact chips below the compact threshold", () => {
    const env = installFrameAndResizeObserver();
    const columnEl = makeColumn();
    renderDock({ session: makeSession({ processes: [proc(1)] }), planSlot, columnEl });
    env.resize(400);
    env.flush();
    expect(dock().getAttribute("data-layout")).toBe("compact");
    expect(dock().querySelector("[data-split]")).toBeNull();
    expect(screen.getByTestId("fake-plan")).toBeTruthy();
    const planColumn = screen.getByTestId("composer-dock-plan");
    const chips = screen.getByTestId("composer-dock-chips");
    expect(planColumn.compareDocumentPosition(chips) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("a collapsed dock restored from storage carries the plan summary segment", () => {
    localStorage.setItem(`${DOCK_COLLAPSED_KEY_PREFIX}s1`, "collapsed");
    renderDock({ session: makeSession({ processes: [proc(1)] }), planSlot, planSummary: "计划 正在重绘主图和扩展图 1/3" });
    expect(segments()).toEqual(["计划 正在重绘主图和扩展图 1/3", "1 background process"]);
  });
});
