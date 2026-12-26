import type { DashboardSession } from "@blackbelt-technology/pi-dashboard-shared/types.js";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { SessionList } from "../../session/SessionList.js";
import { ThemeProvider } from "../../settings/ThemeProvider.js";

const CWD = "/isolated/res-workflow";
const session = (id: string, status = "ended") => ({ id, cwd: CWD, status, source: "tui", startedAt: 1, tokensIn: 0, tokensOut: 0, cost: 0 }) as DashboardSession;

beforeEach(() => {
  localStorage.clear();
  Object.defineProperty(window, "matchMedia", { configurable: true, value: vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })) });
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ success: true, entries: [] }), { headers: { "content-type": "application/json" } })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("directory res-workflow entry", () => {
  it.each([
    ["empty pinned folder", []],
    ["history-only folder", [session("old")]],
    ["multiple sessions sharing a folder", [session("a", "idle"), session("b")]],
  ])("opens one shared pane for an %s", async (_label, sessions) => {
    const user = userEvent.setup();
    const onOpenResearch = vi.fn();
    const { hook } = memoryLocation({ path: "/", static: true });
    render(<Router hook={hook}><ThemeProvider><SessionList sessions={sessions} onSelect={vi.fn()} pinnedDirectories={[CWD]} onOpenResearch={onOpenResearch} /></ThemeProvider></Router>);
    const folder = screen.getByTestId(`folder-home-row-${CWD}`);
    const researchEntry = () => {
      const entry = within(screen.getByTestId("folder-menu-group-open")).getByRole("menuitem", { name: /Open research workbench|打开研究工作台/ });
      expect(screen.getByTestId("folder-menu-item-research")).toBe(entry);
      return entry;
    };
    fireEvent.contextMenu(folder);
    fireEvent.click(researchEntry());
    expect(onOpenResearch.mock.calls).toEqual([[CWD]]);
    fireEvent.keyDown(within(folder).getByTestId("folder-toggle-btn"), { key: "F10", shiftKey: true });
    researchEntry().focus();
    await user.keyboard("{Enter}");
    expect(onOpenResearch.mock.calls).toEqual([[CWD], [CWD]]);
    expect(screen.queryByTestId("session-header-research")).toBeNull();
  });
});
