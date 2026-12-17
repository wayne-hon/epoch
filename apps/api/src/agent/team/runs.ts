import { type Db, getLatestPortfolioSnapshot, getPortfolioSnapshot } from "@epoch/db";
import { type TeamGates, TeamOrchestrator, type TeamRoleUsageEvent } from "./orchestrator";
import type {
  ExistingPortfolio,
  FrozenDataContract,
  PortfolioProvider,
  RoleRunner,
  TeamRunRequest,
  TeamRunResult,
} from "./types";

/**
 * HTTP-facing entry point for a single adversarial team run.
 *
 * The orchestrator owns the pipeline; this module owns the wiring that an HTTP
 * request needs: the frozen data contract, injected human gates, the run id and
 * the portfolio provider that turns stored snapshots into the book the
 * portfolioManager sees.
 */

/**
 * Default frozen dataset contract for a team run whose request does not freeze
 * its own dataset. It mirrors the demo universe the rest of the platform seeds.
 */
export const DEFAULT_TEAM_DATA_CONTRACT: FrozenDataContract = {
  id: "epoch-demo-cn-1d",
  symbol: "600519.SH",
  interval: "1d",
  fields: ["open", "high", "low", "close", "volume"],
  from: "2018-01-01",
  to: "2025-12-31",
  adjustment: "qfq",
  frozen: true,
};

export interface TeamRunServiceOptions {
  /** Injected model boundary. The HTTP layer never imports a provider. */
  runner: RoleRunner;
  /** Immutable dataset contract; defaults to {@link DEFAULT_TEAM_DATA_CONTRACT}. */
  dataContract?: FrozenDataContract;
  /** Human gates. Omitted gates deny by default (fail-closed). */
  gates?: Partial<TeamGates>;
  /**
   * Resolves the current portfolio when the request does not carry one.
   * Defaults to {@link createPortfolioProviderFromDb}, so the team reads the
   * latest stored snapshot; tests inject a fake.
   */
  portfolioProvider?: PortfolioProvider;
  /** Deterministic run ids for tests; defaults to a UUID. */
  createRunId?: () => string;
  /**
   * Sink for per-role token spend. The service only passes it through to the
   * orchestrator; the API layer persists it. Omitted means "accounting off",
   * which is what unit tests that do not care about usage get.
   */
  onUsage?: (event: TeamRoleUsageEvent) => void | Promise<void>;
}

export interface TeamRunInput {
  question: string;
  /** Optional research hypothesis this run refines. */
  hypothesisId?: string;
  /** Stored portfolio snapshot to use; omitted means the latest one. */
  portfolioSnapshotId?: string;
  /** Explicit portfolio for this run (overrides the stored snapshot). */
  portfolio?: ExistingPortfolio;
}

/**
 * The default portfolio provider: reads the store, never invents a book.
 *
 * With `portfolioSnapshotId` it loads exactly that snapshot (unknown ids read as
 * `null`); otherwise it asks for the newest snapshot across books. `null` means
 * "no portfolio data" and tells the portfolioManager not to size the candidate.
 */
export function createPortfolioProviderFromDb(db: Db): PortfolioProvider {
  return async (request) => {
    const snapshot = request.portfolioSnapshotId
      ? await getPortfolioSnapshot(db, request.portfolioSnapshotId)
      : await getLatestPortfolioSnapshot(db);
    if (!snapshot) return null;
    // Only the state of the book crosses the role boundary: no ids, notes or
    // write timestamps.
    return { asOf: snapshot.asOf, nav: snapshot.nav, positions: snapshot.positions };
  };
}

export class TeamRunService {
  private readonly options: TeamRunServiceOptions;

  constructor(options: TeamRunServiceOptions) {
    this.options = options;
  }

  async run(
    input: TeamRunInput,
    session?: {
      signal?: AbortSignal;
      beforeRole: () => void;
      charge: (tokens: number, estimated: boolean) => void;
    },
  ): Promise<TeamRunResult> {
    const orchestrator = new TeamOrchestrator({
      runner: session
        ? async (role, prompt, context, onUsage) => {
            session.signal?.throwIfAborted();
            session.beforeRole();
            const result = await this.options.runner(
              role,
              prompt,
              context,
              async (usage) => {
                session.charge(usage.tokens, usage.estimated);
                await onUsage?.(usage);
              },
              session.signal,
            );
            session.signal?.throwIfAborted();
            return result;
          }
        : this.options.runner,
      dataContract: this.options.dataContract ?? DEFAULT_TEAM_DATA_CONTRACT,
      gates: this.options.gates,
      portfolioProvider: session ? async () => null : this.options.portfolioProvider,
      createRunId: this.options.createRunId,
      onRoleUsage: this.options.onUsage,
    });

    const request: TeamRunRequest = { question: input.question };
    if (input.hypothesisId) request.hypothesisId = input.hypothesisId;
    if (input.portfolioSnapshotId) request.portfolioSnapshotId = input.portfolioSnapshotId;
    if (input.portfolio) request.portfolio = input.portfolio;

    return orchestrator.run(request);
  }
}
