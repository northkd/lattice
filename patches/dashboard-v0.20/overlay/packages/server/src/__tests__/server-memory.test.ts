import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createFitWorkerPool } from "../attachments/fit-worker-pool.js";
import { createOpenSpecPollWorkerPool } from "../openspec/openspec-poll-worker-pool.js";
import { createSessionLoadWorkerPool } from "../session/session-load-worker-pool.js";

const workers: FakeWorker[] = [];
class FakeWorker extends EventEmitter {
  constructor() { super(); workers.push(this); }
  postMessage = vi.fn();
  terminate = vi.fn(async () => 0);
  reply(id: number) {
    this.emit("message", { jobId: id, id, success: true, events: [], results: [], ok: true, response: {} });
  }
}
vi.mock("node:worker_threads", async (original) => ({
  ...await original<typeof import("node:worker_threads")>(),
  get Worker() { return FakeWorker; },
}));
const imageLoad = vi.hoisted(() => vi.fn());
vi.mock("jimp", () => { imageLoad(); return { Jimp: {}, JimpMime: {} }; });

beforeEach(() => { workers.length = 0; vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it("does not load the image decoder on server startup", () => {
  expect(imageLoad).not.toHaveBeenCalled();
});

it("retires idle workers independently, preserving queued jobs and ignoring late errors", async () => {
  const opts = { timeoutMs: 600_000 };
  const fit = createFitWorkerPool(opts);
  const poll = createOpenSpecPollWorkerPool(opts);
  const session = createSessionLoadWorkerPool(opts);
  const run = () => Promise.all([
    fit.fit({ blocks: [] }),
    poll.process({ cwd: "/tmp", changesRoot: "/tmp", hasOpenspecDir: false, gateEnabled: true,
      listResult: [], perChange: [], groupAssignments: {} }),
    session.load({ sessionId: "s", raw: "" }).result,
  ]);
  const first = run(), second = run();
  expect(workers).toHaveLength(3);
  for (const w of workers) w.reply(1);
  await first;
  vi.advanceTimersByTime(180_000);
  for (const w of workers) {
    expect(w.terminate).not.toHaveBeenCalled();
    w.reply(2);
  }
  await second;
  vi.advanceTimersByTime(60_000);
  const third = run();
  vi.advanceTimersByTime(90_000);
  for (const w of workers) {
    expect(w.terminate).not.toHaveBeenCalled();
    w.reply(3);
  }
  await third;
  vi.advanceTimersByTime(180_000);
  for (const w of workers) expect(w.terminate).toHaveBeenCalledOnce();
  const fourth = run();
  expect(workers).toHaveLength(6);
  for (const w of workers.slice(0, 3)) w.emit("error", new Error("retired"));
  for (const w of workers.slice(3)) {
    expect(w.terminate).not.toHaveBeenCalled();
    w.reply(4);
  }
  await fourth;
  await Promise.all([fit.dispose(), poll.dispose(), session.dispose()]);
  expect(vi.getTimerCount()).toBe(0);
});

it("waits for an abandoned load to actually finish before retirement", async () => {
  const pool = createSessionLoadWorkerPool();
  const job = pool.load({ sessionId: "s", raw: "" });
  pool.cancel(job.jobId);
  await job.result;
  vi.advanceTimersByTime(180_000);
  expect(workers[0].terminate).not.toHaveBeenCalled();
  workers[0].reply(job.jobId);
  vi.advanceTimersByTime(180_000);
  expect(workers[0].terminate).toHaveBeenCalledOnce();
  await pool.dispose();
});
