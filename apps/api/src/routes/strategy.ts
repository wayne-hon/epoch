import {
  appendAudit,
  buryStrategy,
  getStrategy,
  InvalidStrategyTransitionError,
  listGraveyard,
  StrategyNotFoundError,
  transitionStrategy,
} from "@epoch/db";
import { createRoute } from "@hono/zod-openapi";
import {
  BuryStrategyBodySchema,
  BuryStrategyResponseSchema,
  GraveyardListQuerySchema,
  GraveyardListResponseSchema,
  StrategyParamsSchema,
  StrategyResponseSchema,
  StrategyTransitionBodySchema,
  StrategyTransitionResponseSchema,
} from "../contracts";
import { notFound, unprocessable } from "../lib/errors";
import { requireRole } from "../middleware/roles";
import { errorContent, jsonContent } from "./shared";
import type { ApiApp, Schema } from "./types";

/**
 * Strategy lifecycle routes.
 *
 * The state machine lives in `@epoch/db` (`STRATEGY_TRANSITIONS`); this module
 * only translates it to HTTP: an illegal move is a 422 (the request is
 * well-formed but the state machine rejects it), an unknown strategy is a 404.
 * `retired` is terminal, and the graveyard is a separate, deduplicated record:
 * burying a strategy twice for the same cause returns the original burial.
 *
 * Route order matters: `/strategies/graveyard` is literal and is registered
 * before `/strategies/{id}`, so the id route never swallows it.
 */

const transitionRoute = createRoute({
  method: "post",
  path: "/api/v1/research/strategies/{id}/transition",
  tags: ["research"],
  summary: "Move a strategy through its lifecycle",
  description:
    "Valid legal transitions: `draft → probation → active → weighted`, plus any non-terminal state → `retired`; `weighted` may step back to `active`/`probation`, and `retired` is terminal. The first transition of an unknown strategy must target `draft` (that creates it at version 1 and returns 201). Every accepted transition bumps `version`. An illegal transition returns 422 and writes nothing.",
  operationId: "transitionStrategy",
  request: {
    params: StrategyParamsSchema,
    body: {
      required: true,
      content: { "application/json": { schema: StrategyTransitionBodySchema } },
    },
  },
  responses: {
    200: jsonContent(StrategyTransitionResponseSchema, "Strategy after the transition"),
    201: jsonContent(
      StrategyTransitionResponseSchema,
      "Strategy registered by its first transition",
    ),
    400: errorContent("Invalid body"),
    403: errorContent("Insufficient role: requires `approver` or higher"),
    404: errorContent("Strategy not found and the target is not `draft`"),
    422: errorContent("Illegal lifecycle transition"),
  },
});

const getStrategyRoute = createRoute({
  method: "get",
  path: "/api/v1/research/strategies/{id}",
  tags: ["research"],
  summary: "Current lifecycle position of a strategy",
  operationId: "getStrategyState",
  request: { params: StrategyParamsSchema },
  responses: {
    200: jsonContent(StrategyResponseSchema, "Strategy lifecycle state"),
    404: errorContent("Strategy not found"),
  },
});

const graveyardRoute = createRoute({
  method: "get",
  path: "/api/v1/research/strategies/graveyard",
  tags: ["research"],
  summary: "List buried strategies, newest first",
  operationId: "listStrategyGraveyard",
  request: { query: GraveyardListQuerySchema },
  responses: {
    200: jsonContent(GraveyardListResponseSchema, "Graveyard entries"),
  },
});

const buryRoute = createRoute({
  method: "post",
  path: "/api/v1/research/strategies/{id}/bury",
  tags: ["research"],
  summary: "Record why a strategy died",
  description:
    "Appends a post-mortem with `reasonCode` (`data | logic | cost | luck`) and free-form `evidence`. The same `(strategyId, reasonCode)` can only be recorded once: a duplicate returns the original burial with `created: false` (HTTP 200). Burying does not mutate the lifecycle state — retire it explicitly via `/transition`.",
  operationId: "buryStrategy",
  request: {
    params: StrategyParamsSchema,
    body: {
      required: true,
      content: { "application/json": { schema: BuryStrategyBodySchema } },
    },
  },
  responses: {
    201: jsonContent(BuryStrategyResponseSchema, "Newly recorded burial"),
    200: jsonContent(BuryStrategyResponseSchema, "The same cause was already recorded"),
    400: errorContent("Invalid body"),
    403: errorContent("Insufficient role: requires `approver` or higher"),
    404: errorContent("Strategy not found"),
  },
});

/** Maps the repository's state-machine errors onto the public HTTP error codes. */
function transitionFailure(error: unknown): never {
  if (error instanceof InvalidStrategyTransitionError) {
    throw unprocessable(`Illegal strategy transition: ${error.message}`, {
      strategyId: error.strategyId,
      from: error.from,
      to: error.to,
      allowed: error.allowed,
    });
  }
  if (error instanceof StrategyNotFoundError) {
    throw notFound(`Unknown strategy "${error.strategyId}"`);
  }
  throw error;
}

export function registerStrategyRoutes<S extends Schema, B extends string>(app: ApiApp<S, B>) {
  // P4: moving a strategy through its lifecycle and recording a post-mortem are
  // human decisions (the "human approves" half of the architecture), so both
  // require `approver` or higher. `researcher` may author and validate evidence,
  // but it may not promote or retire a strategy; `viewer` cannot write at all.
  //
  // These two paths are registered as middleware here (not inside the handlers)
  // so a denied request writes no evidence and never reaches the state machine.
  // The blanket `/research/*` write guard explicitly defers these paths to these
  // checks, which is why a `researcher` is refused with "approver required"
  // rather than "researcher required".
  app.use(
    "/api/v1/research/strategies/:id/transition",
    requireRole("approver", { entity: "strategy" }),
  );
  app.use("/api/v1/research/strategies/:id/bury", requireRole("approver", { entity: "strategy" }));

  return app
    .openapi(graveyardRoute, async (c) => {
      const { limit, offset } = c.req.valid("query");
      const burials = await listGraveyard(c.get("db"), { limit, offset });
      return c.json({ burials }, 200);
    })
    .openapi(transitionRoute, async (c) => {
      const { id } = c.req.valid("param");
      const body = c.req.valid("json");
      let created = false;
      let strategy: Awaited<ReturnType<typeof transitionStrategy>>;
      try {
        const existing = await getStrategy(c.get("db"), id);
        created = existing === null;
        strategy = await transitionStrategy(c.get("db"), id, body.to, { reason: body.reason });
      } catch (error) {
        return transitionFailure(error);
      }

      await appendAudit(c.get("db"), {
        actorId: c.get("user")?.id ?? null,
        action: "strategy.transition",
        entity: "strategy",
        entityId: strategy.strategyId,
        requestId: c.get("requestId"),
        payload: {
          state: strategy.state,
          version: strategy.version,
          reason: strategy.reason,
          created,
        },
      });

      return c.json({ strategy, created }, created ? 201 : 200);
    })
    .openapi(getStrategyRoute, async (c) => {
      const { id } = c.req.valid("param");
      const strategy = await getStrategy(c.get("db"), id);
      if (!strategy) throw notFound(`Unknown strategy "${id}"`);
      return c.json({ strategy }, 200);
    })
    .openapi(buryRoute, async (c) => {
      const { id } = c.req.valid("param");
      const body = c.req.valid("json");
      const strategy = await getStrategy(c.get("db"), id);
      if (!strategy) throw notFound(`Unknown strategy "${id}"`);

      const { burial, created } = await buryStrategy(c.get("db"), {
        strategyId: id,
        reasonCode: body.reasonCode,
        evidence: body.evidence,
      });

      await appendAudit(c.get("db"), {
        actorId: c.get("user")?.id ?? null,
        action: "strategy.bury",
        entity: "strategy",
        entityId: id,
        requestId: c.get("requestId"),
        payload: { reasonCode: burial.reasonCode, evidence: burial.evidence, created },
      });

      return c.json({ burial, created }, created ? 201 : 200);
    });
}
