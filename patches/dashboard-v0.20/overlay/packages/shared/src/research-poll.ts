/** Only these fields can be elided. Timestamps, permissions and revisions always travel. */
export const RESEARCH_POLL_HEADER = "x-pi-research-poll";
export const RESEARCH_POLL_SCHEMA = "pi-research-poll.v1";
export const RESEARCH_POLL_FIELDS = [
  "adoption", "ledger.jsonl", "events.jsonl", "auto-run.json",
  "tenures", "plans", "nativeQueue", "communications", "routerState", "blackboard",
  "executions", "relations", "configuration", "actions", "sessions",
] as const;

export type PollData = Record<string, unknown> & { research?: Record<string, unknown> };
export function pollContainer(data: PollData, field: typeof RESEARCH_POLL_FIELDS[number]) {
  return field.includes(".") ? data.research : data;
}
