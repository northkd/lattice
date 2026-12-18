import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { ThinkingBlock } from "../../chat/ThinkingBlock.js";
import { ThemeProvider } from "../../settings/ThemeProvider.js";
import { ThinkingTranslationProvider, useThinkingTranslation } from "../../../hooks/useThinkingTranslation.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ThinkingTranslationPanel } from "../ThinkingTranslationPanel.js";
import { ThinkingTranslationSettings } from "../ThinkingTranslationSettings.js";

vi.mock("../../../lib/i18n/i18n.js", () => ({ t: (_key: string, _vars: unknown, fallback?: string) => fallback ?? _key, useI18n: () => ({ language: "zh-CN", t: (_key: string, _vars: unknown, fallback: string) => fallback }) }));
vi.mock("../../../lib/api/api-context.js", () => ({ useApiBase: () => "" }));
vi.mock("../../../lib/api/res-workflow-api.js", () => ({ getResWorkflowModels: async () => [{ provider: "fake", id: "nested/translator", name: "Nested translator" }, { provider: "other", id: "translator", name: "Other translator" }] }));
vi.mock("../../settings/ModelSelector.js", () => ({ ModelSelector: ({ current, models, onSelect }: any) => <select aria-label="translation model" value={current ?? ""} onChange={(event) => onSelect(event.target.value)}><option value="">Choose</option>{models.map((m: any) => <option key={`${m.provider}/${m.id}`} value={`${m.provider}/${m.id}`}>{m.name}</option>)}</select> }));

class FakeSocket extends EventTarget {
  send = vi.fn();
  message(frame: unknown) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) })); }
}
const frame = (patch: Record<string, unknown> = {}) => ({ type: "thinking_translation", kind: "snapshot", sessionId: "session-one", runtimeId: "runtime-one", generation: 1, sequence: 1, turnId: "turn-one", expiresAt: Date.now() + 30_000, blocks: [{ messageId: "message-one", blockId: "0:0", original: "Observable thinking.", translation: "可见思考译文。" }], ...patch });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("transient thinking translation panel", () => {
  it("uses display memory, supports original comparison and clears at TTL without storage or requests", async () => {
    vi.useFakeTimers();
    const storage = vi.spyOn(Storage.prototype, "setItem");
    const socket = new FakeSocket();
    render(<ThinkingTranslationPanel sessionId="session-one" ws={socket as unknown as WebSocket} connected />);
    expect(screen.queryByTestId("thinking-translation-panel")).toBeNull();
    act(() => socket.message(frame()));
    expect(screen.getByText("可见思考译文。")).toBeTruthy();
    const summary = screen.getByText("查看原文对照");
    fireEvent.click(summary);
    expect(screen.getByText("Observable thinking.")).toBeTruthy();
    expect(storage).not.toHaveBeenCalled(); expect(socket.send).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(30_001));
    expect(screen.queryByTestId("thinking-translation-panel")).toBeNull();
  });
  it("isolates session, generation and disconnect; late old frames never reappear", () => {
    const socket = new FakeSocket();
    const view = render(<ThinkingTranslationPanel sessionId="session-one" ws={socket as unknown as WebSocket} connected />);
    act(() => socket.message(frame()));
    expect(screen.getByText("可见思考译文。")).toBeTruthy();
    act(() => socket.message(frame({ generation: 0, sequence: 100, blocks: [{ messageId: "older", blockId: "0", original: "old", translation: "过期译文" }] })));
    expect(screen.queryByText("过期译文")).toBeNull();
    view.rerender(<ThinkingTranslationPanel sessionId="session-two" ws={socket as unknown as WebSocket} connected />);
    expect(screen.queryByText("可见思考译文。")).toBeNull();
    act(() => socket.message(frame({ sequence: 2 })));
    expect(screen.queryByTestId("thinking-translation-panel")).toBeNull();
    act(() => socket.message(frame({ sessionId: "session-two" })));
    expect(screen.getByText("可见思考译文。")).toBeTruthy();
    act(() => socket.dispatchEvent(new Event("close")));
    act(() => socket.message(frame({ sessionId: "session-two", sequence: 2 })));
    expect(screen.queryByTestId("thinking-translation-panel")).toBeNull();
  });
  it("never returns an old snapshot even in the first render after same-session socket replacement", () => {
    const first = new FakeSocket(), second = new FakeSocket();
    const samples: Array<ReturnType<typeof useThinkingTranslation>> = [];
    const hook = renderHook(({ ws }) => { const value = useThinkingTranslation("session-one", ws, true); samples.push(value); return value; }, { initialProps: { ws: first as unknown as WebSocket } });
    act(() => first.message(frame()));
    expect(hook.result.current.snapshot).not.toBeNull();
    const before = samples.length;
    hook.rerender({ ws: second as unknown as WebSocket });
    expect(samples.slice(before).every((sample) => sample.snapshot === null && !sample.blocked)).toBe(true);
    act(() => first.message(frame({ sequence: 2 })));
    expect(hook.result.current.snapshot).toBeNull();
  });
  it("a translation failure has a local status only and cannot write chat messages", () => {
    const socket = new FakeSocket();
    render(<ThinkingTranslationPanel sessionId="session-one" ws={socket as unknown as WebSocket} connected />);
    const status = frame({ kind: "status", state: "blocked", blocks: undefined });
    act(() => socket.message(status));
    expect(screen.getByRole("status").textContent).toContain("原始回答继续");
    expect(socket.send).not.toHaveBeenCalled();
  });
});

describe("separate explicit translation consent", () => {
  const initial = { success: true, sessionId: "session-one", enabled: false, model: null, runtime: "pending-safe-load" };
  it("does nothing without a session; cancellation never authorizes or switches the main model", async () => {
    const fetch = vi.fn(async () => Response.json(initial)); vi.stubGlobal("fetch", fetch);
    const view = render(<ThinkingTranslationSettings />);
    expect(fetch).not.toHaveBeenCalled();
    expect(screen.getByText("请先选择一个 Pi 会话，再为该会话授权翻译。")).toBeTruthy();
    view.rerender(<ThinkingTranslationSettings sessionId="session-one" cwd="/isolated/qa" />);
    await screen.findByText(/插件待安全加载/);
    fireEvent.click(screen.getByRole("button", { name: "选择模型并授权" }));
    await screen.findByRole("dialog");
    expect((screen.getByRole("button", { name: "确认授权" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(fetch.mock.calls.every((call: any[]) => !call[1]?.method || call[1].method === "GET")).toBe(true);
  });
  it("requires model plus scope confirmation and preserves nested physical model IDs", async () => {
    const fetch = vi.fn(async (_url: unknown, options?: RequestInit) => options?.method === "PUT" ? Response.json({ ...initial, enabled: true, model: { provider: "fake", id: "nested/translator" } }) : Response.json(initial));
    vi.stubGlobal("fetch", fetch);
    render(<ThinkingTranslationSettings sessionId="session-one" cwd="/isolated/qa" />);
    await waitFor(() => expect((screen.getByRole("button", { name: "选择模型并授权" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "选择模型并授权" }));
    await screen.findByRole("option", { name: "Nested translator" });
    fireEvent.change(screen.getByLabelText("translation model"), { target: { value: "fake/nested/translator" } });
    expect((screen.getByRole("button", { name: "确认授权" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "确认授权" }));
    await waitFor(() => expect(fetch.mock.calls.some((call: any[]) => call[1]?.method === "PUT")).toBe(true));
    const put = fetch.mock.calls.find((call: any[]) => call[1]?.method === "PUT")!;
    expect(JSON.parse(String(put[1]?.body))).toEqual({ sessionId: "session-one", enabled: true, model: { provider: "fake", id: "nested/translator" }, consent: true });
    expect(fetch.mock.calls.some((call: any[]) => String(call[0]).includes("set_model"))).toBe(false);
  });
});

describe("inline thinking block replacement", () => {
  it("replaces original reasoning content in place without separate panel or toggle, and persists across clear, TTL, and reconnect", () => {
    vi.useFakeTimers();
    if (!window.matchMedia) {
      Object.defineProperty(window, "matchMedia", {
        writable: true,
        configurable: true,
        value: vi.fn().mockImplementation((query: string) => ({
          matches: false,
          media: query,
          onchange: null,
          addListener: vi.fn(),
          removeListener: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          dispatchEvent: vi.fn(),
        })),
      });
    }
    const storage = vi.spyOn(Storage.prototype, "setItem");
    const socket = new FakeSocket();
    const firstSection = "Checking config\n\nFirst inspect the service configuration.";
    const secondSection = "Then verify the route handler behaviour.";
    const originalThinking = `${firstSection}\n\n${secondSection}`;

    const view = render(
      <ThemeProvider>
        <ThinkingTranslationProvider sessionId="session-one" ws={socket as unknown as WebSocket} connected>
          <ThinkingBlock content={originalThinking} streamedLive autoCollapseMs={0} />
        </ThinkingTranslationProvider>
      </ThemeProvider>,
    );
    storage.mockClear();

    expect(screen.queryByTestId("thinking-translation-panel")).toBeNull();
    expect(screen.getByTestId("reasoning-body").textContent).toContain("Checking config");
    expect(screen.queryByText("查看原文对照")).toBeNull();

    // Streaming first paragraph replaces inline while second paragraph keeps streaming in English.
    act(() => socket.message(frame({
      sequence: 1,
      blocks: [{ messageId: "m1", blockId: "0:0", original: firstSection, translation: "检查配置\n\n首先检查服务配置。" }],
    })));
    expect(screen.getByTestId("reasoning-body").textContent).toContain("检查配置");
    expect(screen.getByTestId("reasoning-body").textContent).toContain("Then verify the route handler behaviour.");

    // Second paragraph finishes -> entire thinking block is now Chinese with no original-text toggle.
    act(() => socket.message(frame({
      sequence: 2,
      blocks: [
        { messageId: "m1", blockId: "0:0", original: firstSection, translation: "检查配置\n\n首先检查服务配置。" },
        { messageId: "m1", blockId: "0:1", original: secondSection, translation: "随后验证路由处理器行为。" },
      ],
    })));
    const bodyText = screen.getByTestId("reasoning-body").textContent ?? "";
    expect(bodyText).toContain("首先检查服务配置。");
    expect(bodyText).toContain("随后验证路由处理器行为。");
    expect(bodyText).not.toContain("Checking config");
    expect(screen.queryByText("查看原文对照")).toBeNull();

    // Clear frame (turn_start / TTL expire) + >60s elapsed + socket reconnect all retain Chinese in the active tab.
    act(() => socket.message(frame({ kind: "clear", sequence: 3, blocks: undefined })));
    act(() => vi.advanceTimersByTime(60_000));
    const replacementSocket = new FakeSocket();
    view.rerender(
      <ThemeProvider>
        <ThinkingTranslationProvider sessionId="session-one" ws={replacementSocket as unknown as WebSocket} connected>
          <ThinkingBlock content={originalThinking} streamedLive autoCollapseMs={0} />
        </ThinkingTranslationProvider>
      </ThemeProvider>,
    );
    expect(screen.getByTestId("reasoning-body").textContent).toContain("首先检查服务配置。");

    // Cross-session isolation and explicit disable restoration.
    view.rerender(
      <ThemeProvider>
        <ThinkingTranslationProvider sessionId="session-two" ws={replacementSocket as unknown as WebSocket} connected>
          <ThinkingBlock content={originalThinking} streamedLive autoCollapseMs={0} />
        </ThinkingTranslationProvider>
      </ThemeProvider>,
    );
    expect(screen.getByTestId("reasoning-body").textContent).toContain("Checking config");

    view.rerender(
      <ThemeProvider>
        <ThinkingTranslationProvider sessionId="session-one" ws={replacementSocket as unknown as WebSocket} connected>
          <ThinkingBlock content={originalThinking} streamedLive autoCollapseMs={0} />
        </ThinkingTranslationProvider>
      </ThemeProvider>,
    );
    expect(screen.getByTestId("reasoning-body").textContent).toContain("首先检查服务配置。");

    act(() => replacementSocket.message(frame({ kind: "status", state: "disabled", sequence: 1, blocks: undefined })));
    expect(screen.getByTestId("reasoning-body").textContent).toContain("Checking config");
    expect(storage).not.toHaveBeenCalled();
    expect(socket.send).not.toHaveBeenCalled();
    expect(replacementSocket.send).not.toHaveBeenCalled();
  });
});
