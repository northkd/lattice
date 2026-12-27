import { createHash } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { pollContainer, type PollData, RESEARCH_POLL_FIELDS, RESEARCH_POLL_HEADER, RESEARCH_POLL_SCHEMA } from "@blackbelt-technology/pi-dashboard-shared/research-poll.js";

export function acceptsResearchPoll(request: FastifyRequest) {
  const header = request.headers[RESEARCH_POLL_HEADER];
  return typeof header === "string" && header.length <= 1024 && /^v1(?:,[\w-]{43})*$/.test(header);
}

/** Called only after authorizing and reading the complete, current GET snapshot. */
export function pollResponse(request: FastifyRequest, reply: FastifyReply, snapshot: unknown) {
  reply.header("Cache-Control", "private, no-store");
  if (!acceptsResearchPoll(request) || !snapshot || typeof snapshot !== "object") return snapshot;

  const known = new Set(String(request.headers[RESEARCH_POLL_HEADER]).split(","));
  const data: PollData = { ...snapshot };
  if (data.research) data.research = { ...data.research };
  const tags: Record<string, string> = {};
  for (const field of RESEARCH_POLL_FIELDS) {
    const container = pollContainer(data, field);
    if (container?.[field] == null) continue;
    const tag = createHash("sha256").update(field).update("\0").update(JSON.stringify(container[field])).digest("base64url");
    tags[field] = tag;
    if (known.has(tag)) delete container[field];
  }
  return { schema: RESEARCH_POLL_SCHEMA, tags, data };
}
