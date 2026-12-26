/**
 * Desktop session header redesign.
 * See changes: redesign-split-layout-controls, reorganize-session-header.
 *
 * Covers test-plan E4, E6, E7, E12, E13, E21, P1 (+ the layout-order contract).
 */

import type { DashboardSession } from "@blackbelt-technology/pi-dashboard-shared/types.js";
import { mdiFileCompare } from "@mdi/js";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type React from "react";
import { Profiler } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createInitialState } from "../../lib/chat/event-reducer.js";

const headerRenders = vi.hoisted(() => ({ n: 0 }));
vi.mock("../extension-ui/FooterSegmentSlot.js", () => ({
  FooterSegmentSlot: () => {
    headerRenders.n++;
    return null;
  },
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.resetModules();
  vi.doUnmock("../../hooks/useMobile.js");
});
beforeEach(() => localStorage.clear());

function makeSession(overrides?: Partial<DashboardSession>): DashboardSession {
  return {
    id: "s1",
    status: "idle",
    cwd: "/tmp",
    startedAt: Date.now() - 60_000,
    model: "claude-opus-4",
    thinkingLevel: "high",
    piVersion: "0.9.9",
    name: "My session",
    ...overrides,
  } as DashboardSession;
}

async function loadDesktopHeader() {
  vi.doMock("../../hooks/useMobile.js", () => ({ useMobile: () => false }));
  const mod = await import("../session/SessionHeader.js");
  return mod.SessionHeader;
}

async function renderInProvider(node: React.ReactElement) {
  // vi.resetModules creates a fresh context; use the provider from that same graph.
  const { SplitWorkspaceProvider } = await import("../split/SplitWorkspaceContext.js");
  return render(
    <SplitWorkspaceProvider sessionId="s1" cwd="/tmp" orientation="h">
      {node}
    </SplitWorkspaceProvider>,
  );
}

const FOLLOWS = Node.DOCUMENT_POSITION_FOLLOWING;
const openTitleMenu = () => fireEvent.click(screen.getByTestId("session-title-menu"));

describe("SessionHeader layout (desktop)", () => {
  it("switches light and dark modes from the trailing controls", async () => {
    localStorage.setItem("dashboard:theme", "dark");
    const SessionHeader = await loadDesktopHeader();
    const { ThemeProvider } = await import("../settings/ThemeProvider.js");
    await renderInProvider(
      <ThemeProvider>
        <SessionHeader session={makeSession()} state={createInitialState()} />
      </ThemeProvider>,
    );
    const controls = within(screen.getByTestId("session-header-trailing"));
    fireEvent.click(controls.getByRole("button", { name: "Light" }));
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
    fireEvent.click(controls.getByRole("button", { name: "Dark" }));
    expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
    expect(localStorage.getItem("dashboard:theme")).toBe("dark");
  });

  it("orders back → title → reveal → view switch in one row; secondary actions sit in the trailing zone", async () => {
    const SessionHeader = await loadDesktopHeader();
    await renderInProvider(
      <SessionHeader session={makeSession()} state={createInitialState()} onRename={() => {}} showBack onBack={() => {}} onSeekToCard={() => {}} />,
    );
    const back = screen.getByTestId("back-button");
    const title = screen.getByTestId("session-title-menu");
    const reveal = screen.getByTestId("session-header-seek-card");
    const sw = screen.getByTestId("layout-mode-switch");
    expect(back.compareDocumentPosition(title) & FOLLOWS).toBeTruthy();
    expect(title.compareDocumentPosition(reveal) & FOLLOWS).toBeTruthy();
    expect(reveal.compareDocumentPosition(sw) & FOLLOWS).toBeTruthy();
    // Old header layout: the view switch (Chat / Research workbench / Agents / Files)
    // sits next to the title, not at the far right of the trailing controls.
    expect(within(screen.getByTestId("session-header-trailing")).queryByTestId("layout-mode-switch")).toBeNull();
    expect(within(screen.getByTestId("session-header")).getByTestId("layout-mode-switch")).toBe(sw);
  });

  it("does not expose a session-level research entry, even for an old caller", async () => {
    const SessionHeader = await loadDesktopHeader();
    const legacy = { onOpenResearch: vi.fn() };
    await renderInProvider(
      <SessionHeader session={makeSession()} state={createInitialState()} onRename={() => {}} {...legacy} />,
    );
    expect(screen.queryByTestId("session-header-research")).toBeNull();
    expect(screen.getByTestId("layout-mode-switch")).toBeTruthy();
    expect(legacy.onOpenResearch).not.toHaveBeenCalled();
  });

  it("keeps mobile layout controls without a session-level research entry", async () => {
    vi.doMock("../../hooks/useMobile.js", () => ({ useMobile: () => true }));
    const { SessionHeader } = await import("../session/SessionHeader.js");
    const { SplitWorkspaceProvider: MobileProvider } = await import("../split/SplitWorkspaceContext.js");
    render(
      <MobileProvider sessionId="s1" cwd="/tmp" orientation="v">
        <SessionHeader session={makeSession({ name: "Current session" })} state={createInitialState()} showBack onBack={() => {}} mobileActions={{}} />
      </MobileProvider>,
    );
    expect(screen.queryByTestId("session-header-research")).toBeNull();
    expect(screen.queryByTestId("mobile-session-actions")).toBeNull();
    expect(screen.getByTestId("layout-mode-switch")).toBeTruthy();
  });

  it("wraps controls instead of shrinking them into vertical text at narrow desktop widths", async () => {
    const SessionHeader = await loadDesktopHeader();
    await renderInProvider(
      <SessionHeader
        session={makeSession({ name: "Narrow session name", status: "ended", sessionFile: "/tmp/s.jsonl" })}
        state={createInitialState()}
        onRename={() => {}}
        onResume={() => {}}
        onSeekToCard={() => {}}
        onOpenDiffView={() => {}}
        hasFileChanges
      />,
    );
    // The toolbar may wrap as a whole; labels themselves must never break per-character.
    expect(screen.getByTestId("session-header").className).toContain("flex-wrap");
    expect(screen.getByTestId("layout-mode-switch").className).toContain("shrink-0");
    for (const id of ["session-header-seek-card", "changed-files-chip", "header-resume-button", "header-fork-button"]) {
      const control = screen.getByTestId(id);
      expect(control.className).toContain("whitespace-nowrap");
      expect(control.className).toContain("shrink-0");
    }
    // A title clipped by the narrow toolbar remains discoverable in full.
    expect(screen.getByText("Narrow session name").closest("[title]")?.getAttribute("title")).toBe("Narrow session name");
  });

  it("drops model + thinkingLevel, keeps the pi version segment", async () => {
    const SessionHeader = await loadDesktopHeader();
    await renderInProvider(
      <SessionHeader session={makeSession()} state={createInitialState()} onRename={() => {}} onSeekToCard={() => {}} />,
    );
    expect(screen.queryByText("claude-opus-4")).toBeNull();
    expect(screen.queryByText("high")).toBeNull();
    expect(screen.getByText(/pi 0\.9\.9/)).toBeTruthy();
  });
});

describe("SessionHeader context ring moved to composer (E4)", () => {
  const usage = { tokens: 127_000, contextWindow: 1_000_000 };

  it("keeps the desktop header free of the context ring even when the preference is on", async () => {
    const SessionHeader = await loadDesktopHeader();
    const view = await renderInProvider(
      <SessionHeader session={makeSession()} state={{ ...createInitialState(), contextUsage: usage }} contextUsage={usage} showContextRing />,
    );
    expect(screen.queryByTestId("context-ring")).toBeNull();
    expect(screen.queryByRole("button", { name: /show breakdown/ })).toBeNull();
    view.unmount();
  });
});

describe("SessionHeader title menu (E6, E7)", () => {
  const callbacks = () => ({ onRename: vi.fn(), onSeekToCard: vi.fn(), onSetTags: vi.fn(), onRefresh: vi.fn() });

  it("E6 lists Rename, Reveal, Edit tags, Reload in order on a live session", async () => {
    const SessionHeader = await loadDesktopHeader();
    await renderInProvider(<SessionHeader session={makeSession()} state={createInitialState()} {...callbacks()} />);
    openTitleMenu();
    const labels = screen.getAllByRole("menuitem").map((el) => el.textContent ?? "");
    expect(labels[0]).toContain("Rename");
    expect(labels[1]).toContain("Reveal in sidebar");
    expect(labels[2]).toContain("Edit tags");
    expect(labels[3]).toContain("Reload transcript");
    expect(labels[3]).toContain("Re-fetch every event from the server");
    expect(screen.getByRole("separator")).toBeTruthy();
  });

  it("E6 omits Rename for an ended session", async () => {
    const SessionHeader = await loadDesktopHeader();
    await renderInProvider(<SessionHeader session={makeSession({ status: "ended" })} state={createInitialState()} {...callbacks()} />);
    openTitleMenu();
    expect(screen.queryByText("Rename")).toBeNull();
    expect(screen.getAllByRole("menuitem")).toHaveLength(3);
  });

  it("E6 omits Reveal without onSeekToCard and Edit tags without onSetTags", async () => {
    const SessionHeader = await loadDesktopHeader();
    await renderInProvider(<SessionHeader session={makeSession()} state={createInitialState()} onRename={vi.fn()} onRefresh={vi.fn()} />);
    openTitleMenu();
    const text = screen.getAllByRole("menuitem").map((el) => el.textContent).join("|");
    expect(text).not.toContain("Reveal in sidebar");
    expect(text).not.toContain("Edit tags");
    expect(text).toContain("Reload transcript");
  });

  it("E7 Escape closes the menu and focuses the title button", async () => {
    const SessionHeader = await loadDesktopHeader();
    await renderInProvider(<SessionHeader session={makeSession()} state={createInitialState()} {...callbacks()} />);
    openTitleMenu();
    expect(screen.getByRole("menu")).toBeTruthy();
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId("session-title-menu"));
  });

  it("Edit tags opens the tag editor popover", async () => {
    const SessionHeader = await loadDesktopHeader();
    await renderInProvider(<SessionHeader session={makeSession()} state={createInitialState()} {...callbacks()} />);
    openTitleMenu();
    fireEvent.click(screen.getByText("Edit tags"));
    expect(screen.getByRole("dialog", { name: "Add tag" })).toBeTruthy();
  });
});

describe("SessionHeader rename entry points (E12, E13)", () => {
  it("E12 F2 opens the rename input while the header has focus", async () => {
    const SessionHeader = await loadDesktopHeader();
    await renderInProvider(<SessionHeader session={makeSession()} state={createInitialState()} onRename={vi.fn()} />);
    const title = screen.getByTestId("session-title-menu");
    title.focus();
    fireEvent.keyDown(title, { key: "F2" });
    expect(screen.getByDisplayValue("My session")).toBeTruthy();
  });

  it("E12 F2 inside the tag editor input does nothing", async () => {
    const SessionHeader = await loadDesktopHeader();
    await renderInProvider(<SessionHeader session={makeSession()} state={createInitialState()} onRename={vi.fn()} onSetTags={vi.fn()} allTags={[]} />);
    fireEvent.click(screen.getByLabelText("Add tag", { selector: "button" }));
    const input = screen.getByLabelText("Tag name");
    fireEvent.keyDown(input, { key: "F2" });
    expect(screen.queryByDisplayValue("My session")).toBeNull();
  });

  it("E12 F2 does nothing on an ended session", async () => {
    const SessionHeader = await loadDesktopHeader();
    await renderInProvider(<SessionHeader session={makeSession({ status: "ended" })} state={createInitialState()} onRename={vi.fn()} />);
    fireEvent.keyDown(screen.getByTestId("session-title-menu"), { key: "F2" });
    expect(screen.queryByDisplayValue("My session")).toBeNull();
  });

  it("E12 Escape closes the rename input and returns focus to the title button", async () => {
    const SessionHeader = await loadDesktopHeader();
    await renderInProvider(<SessionHeader session={makeSession()} state={createInitialState()} onRename={vi.fn()} />);
    fireEvent.keyDown(screen.getByTestId("session-title-menu"), { key: "F2" });
    const input = screen.getByDisplayValue("My session");
    expect(document.activeElement).toBe(input);
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByDisplayValue("My session")).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId("session-title-menu"));
  });

  it("E13 double-click on the title does not start a rename", async () => {
    const onRename = vi.fn();
    const SessionHeader = await loadDesktopHeader();
    await renderInProvider(<SessionHeader session={makeSession()} state={createInitialState()} onRename={onRename} />);
    fireEvent.doubleClick(screen.getByTestId("session-title-menu"));
    expect(screen.queryByDisplayValue("My session")).toBeNull();
    expect(onRename).not.toHaveBeenCalled();
  });

  it("the rename pencil button is gone", async () => {
    const SessionHeader = await loadDesktopHeader();
    await renderInProvider(<SessionHeader session={makeSession()} state={createInitialState()} onRename={vi.fn()} />);
    expect(screen.queryByTitle("Rename session")).toBeNull();
  });

  it("Rename from the menu opens the input", async () => {
    const SessionHeader = await loadDesktopHeader();
    await renderInProvider(<SessionHeader session={makeSession()} state={createInitialState()} onRename={vi.fn()} />);
    openTitleMenu();
    fireEvent.click(screen.getByText("Rename"));
    expect(screen.getByDisplayValue("My session")).toBeTruthy();
  });
});

describe("SessionHeader Changed Files (E21)", () => {
  it("renders the mdiFileCompare icon + 'Changed Files' text; narrow hides text visually but keeps the name", async () => {
    const SessionHeader = await loadDesktopHeader();
    await renderInProvider(<SessionHeader session={makeSession()} state={createInitialState()} hasFileChanges onOpenDiffView={() => {}} />);
    const chip = screen.getByTestId("changed-files-chip");
    expect(chip.querySelector("svg path")?.getAttribute("d")).toBe(mdiFileCompare);
    expect(chip.textContent).toContain("Changed Files");
    expect(chip.getAttribute("title")).toBe("Changed Files");
    // The word is visually hidden (not removed) below the 760 px container.
    const word = Array.from(chip.querySelectorAll("span")).find((el) => el.textContent === "Changed Files");
    expect(word?.className).toContain("@max-[760px]:sr-only");
  });
});

describe("SessionHeader clock isolation (P1)", () => {
  it("a clock tick re-renders SessionClock only — SessionHeader renders 0 times in 3 s", async () => {
    vi.useFakeTimers();
    const SessionHeader = await loadDesktopHeader();
    const commits = { n: 0 };
    await renderInProvider(
      <Profiler id="header" onRender={() => { commits.n++; }}>
        <SessionHeader session={makeSession({ startedAt: Date.now() })} state={createInitialState()} />
      </Profiler>,
    );
    expect(screen.getByTestId("session-clock").textContent).toBe("running 0s");
    // FooterSegmentSlot is an un-memoised direct child of the header: it only
    // re-renders when SessionHeader itself does.
    headerRenders.n = 0;
    commits.n = 0;
    for (let i = 0; i < 3; i++) {
      await act(async () => {
        vi.advanceTimersByTime(1000);
      });
    }
    expect(headerRenders.n).toBe(0);
    expect(screen.getByTestId("session-clock").textContent).toBe("running 3s");
    // One commit per tick, all of them inside the clock leaf.
    expect(commits.n).toBe(3);
  });
});
