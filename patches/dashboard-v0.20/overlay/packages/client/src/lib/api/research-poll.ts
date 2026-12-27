import { pollContainer, type PollData, RESEARCH_POLL_FIELDS, RESEARCH_POLL_HEADER, RESEARCH_POLL_SCHEMA } from "@blackbelt-technology/pi-dashboard-shared/research-poll.js";
import { fetchJson } from "./fetch-json.js";

// The observation service alone may take 16.5 s. Leave room for queuing and body transfer.
export const RESEARCH_READ_TIMEOUT_MS = 25_000;

interface PollReply { schema: string; tags: Record<string, string>; data: PollData }

/** One in-memory set of parts per live hook, scoped by URL and connection. */
export function createResearchPoll() {
  let previousUrl = "";
  let parts = new Map<string, unknown>();
  return async function read<T>(url: RequestInfo | URL, init?: RequestInit): Promise<T> {
    if (typeof url !== "string" || (init?.method ?? "GET") !== "GET") return fetchJson<T>(url, init);
    const known = previousUrl === url ? parts : new Map<string, unknown>();
    const headers = new Headers(init?.headers);
    headers.set(RESEARCH_POLL_HEADER, ["v1", ...known.keys()].join(","));
    try {
      const body = await fetchJson<PollReply>(url, { ...init, headers });
      init?.signal?.throwIfAborted();
      if (body?.schema !== RESEARCH_POLL_SCHEMA) {
        parts.clear();
        return body as T; // A server running the previous version returns a full snapshot.
      }
      const next = new Map<string, unknown>();
      for (const field of RESEARCH_POLL_FIELDS) {
        const tag = body.tags[field];
        if (tag === undefined) continue;
        const container = pollContainer(body.data, field);
        if (!container || !/^[\w-]{43}$/.test(tag)) throw new Error("同步标记无效");
        if (!Object.hasOwn(container, field)) {
          if (!known.has(tag)) throw new Error("同步数据缺失，下次将重新读取");
          container[field] = known.get(tag);
        }
        next.set(tag, container[field]);
      }
      previousUrl = url;
      parts = next;
      return body.data as T;
    } catch (error) {
      // A cut connection should not force another multi-megabyte download.
      // HTTP refusals and inconsistent tags must discard the previous parts.
      if (!init?.signal?.aborted && !(error instanceof TypeError || error instanceof SyntaxError)) parts.clear();
      throw error;
    }
  };
}
