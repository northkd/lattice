import type { DashboardSession } from "@blackbelt-technology/pi-dashboard-shared/types.js";
import { lazy, memo, Suspense, useMemo } from "react";
import type { ChatMessage } from "../../lib/chat/event-reducer.js";
import { extractSessionTodoPlan } from "../../lib/chat/session-plan.js";
import { ClaudePlanStrip } from "./ClaudePlanStrip.js";

const ResearchSessionPlanStrip = lazy(() => import("../research/ResearchPlanProgressBar.js")
  .then(module => ({ default: module.ResearchSessionPlanStrip })));

export const SessionPlanStrip = memo(function SessionPlanStrip({ session, messages, connectionGeneration, canLoadResearch, maxVisibleRows }: {
  session: Pick<DashboardSession, "cwd" | "resWorkflow" | "researchSession">;
  messages: readonly ChatMessage[];
  connectionGeneration: number;
  canLoadResearch: boolean;
  /** Cap the checklist to this many visible rows; the rest scrolls vertically. */
  maxVisibleRows?: number;
}) {
  const plan = useMemo(() => extractSessionTodoPlan(messages), [messages]);
  if (plan) return <ClaudePlanStrip title={plan.title} items={plan.items} maxVisibleRows={maxVisibleRows} />;

  const cwd = session.resWorkflow?.canonicalCwd ?? session.researchSession?.workflowCwd ?? session.cwd;
  return canLoadResearch && cwd ? (
    <Suspense fallback={null}>
      <ResearchSessionPlanStrip key={cwd} cwd={cwd} connectionGeneration={connectionGeneration} maxVisibleRows={maxVisibleRows} />
    </Suspense>
  ) : null;
});
