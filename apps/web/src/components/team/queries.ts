import { queryOptions } from "@tanstack/react-query";
import { apiError, client } from "@/lib/api";
import type { TeamGateInput, TeamRunDetail, TeamRunSummary } from "./format";

/**
 * Query hooks for the team approval desk.
 *
 * They live next to the `team` components (not in `lib/queries.ts`) because the
 * whole surface depends on authenticated, user-scoped API endpoints; keeping
 * the keys and the DTO mapping in one place makes cache invalidation after a
 * gate decision or a new run explicit.
 */

/** Newest-first page size for the run list (API caps at 100). */
const RUN_LIMIT = 30;

export const teamRunsQuery = (limit = RUN_LIMIT) =>
  queryOptions({
    queryKey: ["team-runs", limit],
    queryFn: async (): Promise<TeamRunSummary[]> => {
      const response = await client.api.v1.agent.team.runs.$get({ query: { limit } });
      if (!response.ok) throw await apiError(response);
      const body = await response.json();
      return body.runs;
    },
    staleTime: 15_000,
  });

export const teamRunQuery = (runId: string | null) =>
  queryOptions({
    queryKey: ["team-run", runId],
    queryFn: async (): Promise<TeamRunDetail> => {
      const response = await client.api.v1.agent.team.runs[":runId"].$get({
        param: { runId: runId ?? "" },
      });
      if (!response.ok) throw await apiError(response);
      const body = await response.json();
      return body.run;
    },
    enabled: runId !== null,
    staleTime: 15_000,
  });

/** Starts one team run; the API persists it before responding. */
export async function launchTeamRun(input: {
  question: string;
  hypothesisId?: string;
}): Promise<TeamRunDetail["result"]> {
  const response = await client.api.v1.agent.team.runs.$post({ json: input });
  if (!response.ok) throw await apiError(response);
  const body = await response.json();
  return body.run.result;
}

/**
 * Appends one human gate decision.
 *
 * Append-only by design: the response is the updated run, and no role is
 * re-run. A `final` approval on a halted run flips its status to `completed`.
 */
export async function decideTeamGate(runId: string, input: TeamGateInput): Promise<TeamRunDetail> {
  const response = await client.api.v1.agent.team.runs[":runId"].gate.$post({
    param: { runId },
    json: input,
  });
  if (!response.ok) throw await apiError(response);
  const body = await response.json();
  return body.run;
}
