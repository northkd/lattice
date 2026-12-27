import { afterEach, expect, it, vi } from "vitest";
import { createResearchPoll } from "../research-poll.js";

afterEach(() => vi.unstubAllGlobals());

it("reuses matching parts, keeps fresh timestamps, and drops removed or refused data", async () => {
  const tag = "a".repeat(43);
  const tags = { "ledger.jsonl": tag };
  const reply = (research: object) => Response.json({ schema: "pi-research-poll.v1", tags, data: { research } });
  const fetch = vi.fn()
    .mockResolvedValueOnce(reply({ "ledger.jsonl": "history", "state.json": "old", "events.jsonl": "event" }))
    .mockResolvedValueOnce(reply({ "state.json": "fresh" }))
    .mockResolvedValueOnce(new Response("denied", { status: 403 }))
    .mockResolvedValueOnce(reply({}))
    .mockResolvedValueOnce(Response.json({ legacy: true }));
  vi.stubGlobal("fetch", fetch);
  const read = createResearchPoll();
  await read("/one");
  expect(await read("/one")).toEqual({ research: { "ledger.jsonl": "history", "state.json": "fresh" } });
  await expect(read("/one")).rejects.toMatchObject({ status: 403 });
  await expect(read("/one")).rejects.toThrow();
  expect(await read("/two")).toEqual({ legacy: true });
  expect(fetch.mock.calls.map(([, init]) => new Headers(init.headers).get("x-pi-research-poll")))
    .toEqual(["v1", "v1," + tag, "v1," + tag, "v1", "v1"]);
});

it("reuses good parts after a network interruption but never sends tags with a write", async () => {
  const tag = "c".repeat(43);
  const reply = (data: object) => Response.json({ schema: "pi-research-poll.v1", tags: { plans: tag }, data });
  const fetch = vi.fn().mockResolvedValueOnce(reply({ plans: [1] }))
    .mockRejectedValueOnce(new TypeError("network")).mockResolvedValueOnce(reply({}))
    .mockResolvedValueOnce(Response.json({ ok: true }));
  vi.stubGlobal("fetch", fetch);
  const read = createResearchPoll();
  await read("/one");
  await expect(read("/one")).rejects.toThrow();
  expect(await read("/one")).toEqual({ plans: [1] });
  await read("/one", { method: "POST" });
  expect(new Headers(fetch.mock.calls[3]?.[1]?.headers).has("x-pi-research-poll")).toBe(false);
});

it("keeps projects separate and ignores an aborted read", async () => {
  const tag = "b".repeat(43);
  const fetch = vi.fn(async () => Response.json({ schema: "pi-research-poll.v1", tags: { plans: tag }, data: { plans: [] } }));
  vi.stubGlobal("fetch", fetch);
  const read = createResearchPoll();
  await read("/one");
  await read("/two");
  const controller = new AbortController();
  controller.abort();
  await expect(read("/two", { signal: controller.signal })).rejects.toThrow();
  expect(new Headers(vi.mocked(globalThis.fetch).mock.calls[1]?.[1]?.headers).get("x-pi-research-poll")).toBe("v1");
});
