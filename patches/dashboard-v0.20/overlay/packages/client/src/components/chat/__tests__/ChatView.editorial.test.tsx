import { DISPLAY_PRESETS } from "@blackbelt-technology/pi-dashboard-shared/display-prefs.js";
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { createInitialState, type ChatMessage } from "../../../lib/chat/event-reducer.js";
import { DisplayPrefsProvider } from "../../../lib/state/DisplayPrefsContext.js";
import { copyText } from "../../../lib/util/clipboard.js";
import { ThemeProvider } from "../../settings/ThemeProvider.js";
import { ChatView } from "../ChatView.js";

vi.mock("../../../lib/util/clipboard.js", () => ({ copyText: vi.fn(async () => true) }));

beforeAll(() => {
  Element.prototype.scrollTo = () => {};
  window.matchMedia = vi.fn((media: string) => ({
    media, matches: false, addEventListener() {}, removeEventListener() {},
  } as MediaQueryList));
});

afterEach(cleanup);

function transcript(messages: ChatMessage[], streamingText = "") {
  const onUndoLast = vi.fn(() => false);
  const onForkFromMessage = vi.fn();
  const view = render(
    <ThemeProvider>
      <DisplayPrefsProvider value={{ global: { ...DISPLAY_PRESETS.standard, reasoning: true }, getSessionOverride: () => undefined }}>
        <ChatView sessionId="s1" toolContext={{}} state={{ ...createInitialState(), messages, streamingText }}
          onForkFromMessage={onForkFromMessage} onUndoLast={onUndoLast} />
      </DisplayPrefsProvider>
    </ThemeProvider>,
  );
  return { ...view, onUndoLast, onForkFromMessage };
}

it.each([
  "Inspect subagent updates above. Answer pending supervisor requests within your authority.",
  "Answer pending supervisor requests within your authority.",
  "Subagent updates above.",
])("keeps the full continuation and its actions behind one disclosure for %s", async (prefix) => {
  const content = prefix + " Keep all remaining text.";
  const { container, onForkFromMessage, onUndoLast } = transcript([
    { id: "user", role: "user", content: "有回信了", timestamp: 1000 },
    { id: "wake", role: "user", content, entryId: "entry", timestamp: 2000 },
  ]);
  const details = container.querySelector("details")!;
  expect(details?.open).toBe(false);
  expect(details.querySelector("summary")?.textContent).toContain("自动续跑提示");
  fireEvent.click(details.querySelector("summary")!);
  expect(details.open).toBe(true);
  const prompt = within(details);
  expect(prompt.getByText(content)).toBeTruthy();
  expect(prompt.getAllByRole("button", { name: /copy as/i })).toHaveLength(2);
  await act(async () => { fireEvent.click(prompt.getByRole("button", { name: /copy as markdown/i })); });
  expect(copyText).toHaveBeenLastCalledWith(content);
  fireEvent.click(prompt.getByTitle(/fork from here/i));
  expect(onForkFromMessage).toHaveBeenCalledWith("entry");
  fireEvent.click(prompt.getByRole("button", { name: "撤销并编辑" }));
  expect(onUndoLast).toHaveBeenCalledWith(content, undefined, { messageId: "wake", entryId: "entry" });
  fireEvent.click(details.querySelector("summary")!);
  expect(details.open).toBe(false);
});

it("keeps human messages open, actions outside the bubble and author labels outside copied prose", () => {
  const { container, getByText, getAllByText, getByRole } = transcript([
    { id: "a", role: "assistant", content: "Complete reply", timestamp: 1000 },
    { id: "u", role: "user", content: "有回信了 Inspect subagent updates above.", timestamp: 2000 },
  ], "Live reply");
  expect(container.querySelector("details")).toBeNull();
  const bubble = getByText(/有回信了/).closest(".chat-editorial-user");
  expect(bubble).toBeTruthy();
  expect(bubble?.contains(getByRole("button", { name: "撤销并编辑" }))).toBe(false);
  expect(getAllByText("Lattice")).toHaveLength(2);
  expect(container.querySelector(".chat-stream-live")?.textContent).toContain("Live reply");
  expect(getByText("Complete reply").closest(".markdown-content")?.textContent).toBe("Complete reply");
});

it("fills the padded pane with both committed and live prose", () => {
  const { getByTestId, getByText } = transcript([
    { id: "a", role: "assistant", content: "Committed", timestamp: 1000 },
  ], "Streaming");
  const stream = getByTestId("chat-scroll-container");
  expect([...stream.classList]).toEqual(expect.arrayContaining(["px-4", "sm:px-6", "py-5"]));
  for (const text of ["Committed", "Streaming"]) {
    const prose = getByText(text);
    expect(prose.closest(".chat-cv-skip")?.classList.contains("w-full")).toBe(true);
    expect(prose.closest('[class*="max-w-["]')).toBeNull();
  }
});

it("marks only the settled reply across automatic continuations and resets at a human prompt", () => {
  const { getByText, getByTestId } = transcript([
    { id: "u", role: "user", content: "Research", timestamp: 1000 },
    { id: "a", role: "assistant", content: "Checking sources", timestamp: 2000 },
    { id: "wake", role: "user", content: "  Subagent updates above.", timestamp: 3000 },
    { id: "b", role: "assistant", content: "Results", timestamp: 4000 },
    { id: "u2", role: "user", content: "Quick question", timestamp: 5000 },
    { id: "c", role: "assistant", content: "Direct reply", timestamp: 6000 },
  ]);
  const progress = getByText("Checking sources").closest('[data-assistant-kind="intermediate"]');
  expect(progress?.contains(getByText("过程"))).toBe(true);
  const final = getByText("Results").closest('[data-assistant-kind="final"]');
  expect(final?.classList.contains("border-t")).toBe(true);
  const badge = getByTestId("final-reply-badge");
  expect(badge.textContent).toBe("最终答复");
  expect(final?.contains(badge)).toBe(true);
  expect(getByText("Direct reply").closest('[data-assistant-kind="simple"]')?.classList.contains("border-t")).toBe(false);
});

it("keeps earlier finals while the active turn streams and leaves the live tail action-free", () => {
  const { getByText, getByTestId, container } = transcript([
    { id: "t", role: "thinking", content: "Reasoning", timestamp: 1000 },
    { id: "a", role: "assistant", content: "Prior answer", timestamp: 2000 },
    { id: "u", role: "user", content: "Continue", timestamp: 3000 },
    { id: "wake", role: "user", content: "Inspect subagent updates above.", timestamp: 4000 },
    { id: "b", role: "assistant", content: "Working", timestamp: 5000 },
  ], "Still generating");
  expect(getByText("Prior answer").closest('[data-assistant-kind="final"]')?.contains(getByTestId("final-reply-badge"))).toBe(true);
  expect(getByText("Working").closest('[data-assistant-kind="intermediate"]')).toBeTruthy();
  const tail = container.querySelector(".chat-stream-live")!;
  expect(tail.textContent).toContain("Still generating");
  expect(tail.querySelector("button")).toBeNull();
});

it("keeps a progress note intermediate when tool activity is the last row", () => {
  const { getByText, queryByTestId } = transcript([
    { id: "a", role: "assistant", content: "Inspecting", timestamp: 1000 },
    { id: "r", role: "toolResult", content: "bash", toolName: "bash", toolStatus: "complete", timestamp: 2000 },
  ]);
  expect(getByText("Inspecting").closest('[data-assistant-kind="intermediate"]')).toBeTruthy();
  expect(queryByTestId("final-reply-badge")).toBeNull();
});

it("marks a tool-assisted reply final only after streaming stops, in the same virtual row", () => {
  const state = createInitialState();
  state.messages.push(
    { id: "r", role: "toolResult", content: "bash", toolName: "bash", toolStatus: "complete", timestamp: 1000 },
    { id: "a", role: "assistant", content: "Tool findings", timestamp: 2000 },
  );
  const chat = (isStreaming: boolean) => (
    <ThemeProvider><ChatView state={{ ...state, isStreaming }} toolContext={{}} /></ThemeProvider>
  );
  const { getByText, queryByTestId, getByTestId, rerender } = render(chat(true));
  const row = getByText("Tool findings").closest("[data-row-key]")!;
  expect(queryByTestId("final-reply-badge")).toBeNull();
  rerender(chat(false));
  expect(getByTestId("final-reply-badge").closest("[data-row-key]")).toBe(row);
  expect(row.getAttribute("data-row-key")).toBe("a");
});

it("places one visible borderless copy and fork row below the settled answer", async () => {
  const { getByText, onForkFromMessage } = transcript([
    { id: "a", role: "assistant", content: "Reviewing", timestamp: 1000 },
    { id: "b", role: "assistant", content: "**Conclusion**", timestamp: 2000, entryId: "answer" },
  ]);
  const answer = getByText("Conclusion").closest<HTMLElement>('[data-assistant-kind="final"]')!;
  const actions = answer.lastElementChild!;
  expect(actions.classList.contains("opacity-65")).toBe(true);
  expect(actions.className).not.toMatch(/opacity-0|border-t/);
  const reply = within(answer);
  expect(reply.getAllByRole("button")).toHaveLength(3);
  const markdown = reply.getByTitle(/copy as markdown/i);
  const plain = reply.getByTitle(/copy as plain text/i);
  const fork = reply.getByTitle(/fork from here/i);
  for (const button of [markdown, plain, fork]) expect(actions.contains(button)).toBe(true);
  await act(async () => { fireEvent.click(markdown); });
  expect(copyText).toHaveBeenLastCalledWith("**Conclusion**");
  fireEvent.click(fork);
  expect(onForkFromMessage).toHaveBeenCalledWith("answer");
});

it("keeps nested tool and reasoning disclosures independently operable", () => {
  const { getByTestId } = transcript([
    { id: "t", role: "thinking", content: "Checking", timestamp: 1000 },
    { id: "r", role: "toolResult", content: "bash", toolCallId: "call", toolName: "bash",
      toolStatus: "complete", args: { command: "echo ok" }, result: "ok", timestamp: 1100, duration: 409 },
  ]);
  const group = getByTestId("tool-burst-header");
  expect(group.classList.contains("rounded-full")).toBe(true);
  expect(group.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(group);
  expect(group.getAttribute("aria-expanded")).toBe("true");
  const step = getByTestId("tool-call-step");
  expect(step.getAttribute("data-tool-call-id")).toBe("call");
  const toggle = step.querySelector("button")!;
  expect(toggle.classList.contains("rounded-full")).toBe(true);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  const reasoning = getByTestId("reasoning-block").querySelector("button")!;
  expect(reasoning.classList.contains("rounded-full")).toBe(true);
  expect(reasoning.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(reasoning);
  expect(reasoning.getAttribute("aria-expanded")).toBe("true");
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
});
