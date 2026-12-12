import type { TeamGateOutcome, TeamRun, TeamRunResult } from "@epoch/core";
import { appendTeamGate, createTeamRun, type Db, getTeamRunByRunId, listTeamRuns } from "@epoch/db";

/**
 * Persistence seam for multi-agent team runs.
 *
 * The orchestrator produces a `TeamRunResult`; this store owns the mapping from
 * that result onto the `team_runs` table, so the HTTP layer never talks to
 * Drizzle directly and the storage behaviour is testable without an app.
 *
 * Ownership is enforced by the caller: every method takes the acting user id and
 * the repositories filter on it. A mismatch reads as "not found" rather than
 * "forbidden" so run ids cannot be probed for existence.
 */
export class TeamRunStore {
  constructor(private readonly db: Db) {}

  async create(input: {
    question: string;
    hypothesisId: string | null;
    result: TeamRunResult;
    userId: string | null;
  }): Promise<TeamRun> {
    return createTeamRun(this.db, {
      question: input.question,
      hypothesisId: input.hypothesisId,
      result: input.result,
      userId: input.userId,
    });
  }

  async find(runId: string, userId: string | null): Promise<TeamRun | null> {
    return getTeamRunByRunId(this.db, runId, { userId: userId ?? undefined });
  }

  async list(limit: number, userId: string | null): Promise<TeamRun[]> {
    return listTeamRuns(this.db, { limit, userId: userId ?? undefined });
  }

  /**
   * Appends a human gate decision. Returns null for an unknown run or one owned
   * by somebody else.
   */
  async appendGate(
    runId: string,
    outcome: TeamGateOutcome,
    userId: string | null,
  ): Promise<TeamRun | null> {
    return appendTeamGate(this.db, runId, outcome, { userId: userId ?? undefined });
  }
}
