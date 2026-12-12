import { appendAudit, createSnapshot, listSnapshots, resolveUniverse } from "@epoch/db";
import { createRoute } from "@hono/zod-openapi";
import { z } from "zod";
import {
  CreateExperimentBodySchema,
  CreateGateBodySchema,
  CreateHypothesisBodySchema,
  CreateSnapshotBodySchema,
  CreateTrialBodySchema,
  ExperimentDetailResponseSchema,
  ExperimentListQuerySchema,
  ExperimentListResponseSchema,
  ExperimentResponseSchema,
  ExperimentValidationResponseSchema,
  GateResponseSchema,
  HypothesisListQuerySchema,
  HypothesisListResponseSchema,
  HypothesisResponseSchema,
  HypothesisStatusUpdateSchema,
  SnapshotListQuerySchema,
  SnapshotListResponseSchema,
  SnapshotResponseSchema,
  TrialResponseSchema,
  ValidationRequestSchema,
  ValidationResponseSchema,
} from "../contracts";
import { notFound, unauthorized, unprocessable } from "../lib/errors";
import { resolveLocale } from "../lib/i18n";
import { clientKey, RateLimiter, VALIDATION_LIMITS } from "../lib/rate-limit";
import { enforceRole } from "../middleware/roles";
import {
  appendExperimentTrial,
  changeHypothesisStatus,
  createExperimentRecord,
  createHypothesisRecord,
  getExperimentDetail,
  getHypothesisOrThrow,
  listExperimentRecords,
  listHypothesisRecords,
  recordExperimentGate,
  validateExperiment,
} from "../services/research";

const validationLimiter = new RateLimiter(VALIDATION_LIMITS);

import { recordValidationEvidence } from "../services/registry";
import { executeValidation } from "../services/validation";
import { errorContent, jsonContent } from "./shared";
import type { ApiApp, Schema } from "./types";

/**
 * Research records are evidence: mutations must be attributable. When the app is
 * booted without an auth provider (tests, local demo) we fall back to "system"
 * instead of silently accepting an anonymous actor in production.
 */
function requireActor(c: {
  get: {
    (key: "user"): { id: string } | null;
    (key: "auth"): unknown;
  };
}): string {
  const user = c.get("user");
  if (user) return user.id;
  if (c.get("auth") === null) return "system";
  throw unauthorized("Sign in to modify research records");
}

const IdParamsSchema = z.object({ id: z.uuid() });

const validateRoute = createRoute({
  method: "post",
  path: "/api/v1/research/validate",
  tags: ["research"],
  summary: "Walk-forward validation with purging, deflated Sharpe, PBO and A-share frictions",
  description:
    'Runs the validation engine on daily candles. `dataSource` defaults to `db` (stored history; the instrument must exist). `dataSource: "datasource"` reads `cn.equity.daily` through the datasource interface layer (Eastmoney is blocked today, so the declared fallback `cn.equity.daily_tx` serves it with `degraded: true`), labels the report with the endpoint that actually served the bars (`dataQuality.source`) and always marks it non-PIT — forward-adjusted vendor bars are recomputed after corporate actions, so GATE 01 fails its data-PIT check. `asOf: "YYYY-MM-DD"` pins the run to a point-in-time cut-off: only bars with `ts` and `ingestedAt` at or before that day\u2019s close are used, `dataQuality.pointInTime` becomes a measurement (snapshot registered for the day AND no late-ingested bar in the window), and the consulted snapshot is echoed back. Omitting `asOf` keeps the previous behaviour exactly.',
  operationId: "validateStrategy",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: ValidationRequestSchema } },
    },
  },
  responses: {
    200: jsonContent(ValidationResponseSchema, "Validation report"),
    400: errorContent("Invalid request body"),
    404: errorContent("Instrument not found"),
    422: errorContent(
      "Insufficient history, invalid period grid, or interface-layer fetch failure",
    ),
  },
});

const createSnapshotRoute = createRoute({
  method: "post",
  path: "/api/v1/research/snapshots",
  tags: ["research"],
  summary: "Freeze the instrument universe covered on a trading day (PIT evidence)",
  description:
    "Registers a point-in-time data snapshot: which instruments the store held on `asOf`, a sha256 content hash of that sorted universe, and how many daily bars it held for them up to and including that day. `(asOf, universeHash)` is unique, so posting the same universe twice returns the original row with `created: false` (HTTP 200) instead of minting a second snapshot. `symbols` defaults to every `cn` equity instrument. Validation with `asOf` is only considered point-in-time when a snapshot exists for that day and no bar in the window was ingested later.",
  operationId: "createDataSnapshot",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: CreateSnapshotBodySchema } },
    },
  },
  responses: {
    201: jsonContent(SnapshotResponseSchema, "Newly registered snapshot"),
    200: jsonContent(SnapshotResponseSchema, "The same (asOf, universe) was already registered"),
    400: errorContent("Invalid body"),
    403: errorContent("Insufficient role: requires `researcher` or higher"),
    404: errorContent("A requested symbol is not a known instrument"),
    422: errorContent("The resolved universe is empty"),
  },
});

const listSnapshotsRoute = createRoute({
  method: "get",
  path: "/api/v1/research/snapshots",
  tags: ["research"],
  summary: "List data snapshots, newest first",
  operationId: "listDataSnapshots",
  request: { query: SnapshotListQuerySchema },
  responses: {
    200: jsonContent(SnapshotListResponseSchema, "Registered snapshots"),
  },
});

const createHypothesisRoute = createRoute({
  method: "post",
  path: "/api/v1/research/hypotheses",
  tags: ["research"],
  summary: "Register a falsifiable hypothesis",
  operationId: "createHypothesis",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: CreateHypothesisBodySchema } },
    },
  },
  responses: {
    201: jsonContent(HypothesisResponseSchema, "Created hypothesis"),
    400: errorContent("Invalid body"),
    403: errorContent("Insufficient role: requires `researcher` or higher"),
  },
});

const listHypothesesRoute = createRoute({
  method: "get",
  path: "/api/v1/research/hypotheses",
  tags: ["research"],
  summary: "List hypotheses, newest first",
  operationId: "listHypotheses",
  request: { query: HypothesisListQuerySchema },
  responses: {
    200: jsonContent(HypothesisListResponseSchema, "Hypotheses"),
  },
});

const getHypothesisRoute = createRoute({
  method: "get",
  path: "/api/v1/research/hypotheses/{id}",
  tags: ["research"],
  summary: "Hypothesis detail",
  operationId: "getHypothesis",
  request: { params: IdParamsSchema },
  responses: {
    200: jsonContent(HypothesisResponseSchema, "Hypothesis"),
    404: errorContent("Hypothesis not found"),
  },
});

const updateHypothesisStatusRoute = createRoute({
  method: "post",
  path: "/api/v1/research/hypotheses/{id}/status",
  tags: ["research"],
  summary: "Approve, reject or archive a hypothesis (human gate)",
  operationId: "updateHypothesisStatus",
  request: {
    params: IdParamsSchema,
    body: {
      required: true,
      content: { "application/json": { schema: HypothesisStatusUpdateSchema } },
    },
  },
  responses: {
    200: jsonContent(HypothesisResponseSchema, "Updated hypothesis"),
    400: errorContent("Invalid body"),
    403: errorContent("Insufficient role: requires `researcher` or higher"),
    404: errorContent("Hypothesis not found"),
  },
});

const createExperimentRoute = createRoute({
  method: "post",
  path: "/api/v1/research/experiments",
  tags: ["research"],
  summary: "Create an experiment for an approved hypothesis",
  operationId: "createExperiment",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: CreateExperimentBodySchema } },
    },
  },
  responses: {
    201: jsonContent(ExperimentResponseSchema, "Created experiment"),
    400: errorContent("Invalid body"),
    403: errorContent("Insufficient role: requires `researcher` or higher"),
    404: errorContent("Hypothesis not found"),
  },
});

const listExperimentsRoute = createRoute({
  method: "get",
  path: "/api/v1/research/experiments",
  tags: ["research"],
  summary: "List experiments, optionally filtered by hypothesis",
  operationId: "listExperiments",
  request: { query: ExperimentListQuerySchema },
  responses: {
    200: jsonContent(ExperimentListResponseSchema, "Experiments"),
  },
});

const getExperimentRoute = createRoute({
  method: "get",
  path: "/api/v1/research/experiments/{id}",
  tags: ["research"],
  summary: "Experiment detail with trials and gate records",
  operationId: "getExperiment",
  request: { params: IdParamsSchema },
  responses: {
    200: jsonContent(ExperimentDetailResponseSchema, "Experiment detail"),
    404: errorContent("Experiment not found"),
  },
});

const appendTrialRoute = createRoute({
  method: "post",
  path: "/api/v1/research/experiments/{id}/trials",
  tags: ["research"],
  summary: "Append a trial to an experiment (server-assigned seq)",
  description:
    "Every trial is one degree of freedom in the deflated Sharpe denominator, so the ledger must keep failures too. `seq` is assigned by the server and unique per experiment; the experiment's `trials` counter is updated in the same transaction.",
  operationId: "appendExperimentTrial",
  request: {
    params: IdParamsSchema,
    body: {
      required: true,
      content: { "application/json": { schema: CreateTrialBodySchema } },
    },
  },
  responses: {
    201: jsonContent(TrialResponseSchema, "Trial appended"),
    400: errorContent("Invalid request body"),
    403: errorContent("Insufficient role: requires `researcher` or higher"),
    404: errorContent("Experiment not found"),
  },
});

const validateExperimentRoute = createRoute({
  method: "post",
  path: "/api/v1/research/experiments/{id}/validate",
  tags: ["research"],
  summary: "Run validation for an experiment and register the run as a trial",
  operationId: "validateExperiment",
  request: {
    params: IdParamsSchema,
    body: {
      required: true,
      content: { "application/json": { schema: ValidationRequestSchema.partial() } },
    },
  },
  responses: {
    200: jsonContent(ExperimentValidationResponseSchema, "Validation report and trial"),
    403: errorContent("Insufficient role: requires `researcher` or higher"),
    404: errorContent("Experiment not found"),
    422: errorContent("Insufficient history"),
  },
});

const recordGateRoute = createRoute({
  method: "post",
  path: "/api/v1/research/experiments/{id}/gates",
  tags: ["research"],
  summary: "Record a gate decision (code, paper or small capital)",
  operationId: "recordExperimentGate",
  request: {
    params: IdParamsSchema,
    body: {
      required: true,
      content: { "application/json": { schema: CreateGateBodySchema } },
    },
  },
  responses: {
    201: jsonContent(GateResponseSchema, "Recorded gate"),
    400: errorContent("Invalid body"),
    403: errorContent("Insufficient role: requires `researcher` or higher"),
    404: errorContent("Experiment not found"),
  },
});

export function registerResearchRoutes<S extends Schema, B extends string>(app: ApiApp<S, B>) {
  // Research records are evidence: mutations must be attributable. Reads stay
  // public; writes require a session whenever an auth provider is configured.
  //
  // P4 adds the role tier on top of that: authoring evidence is `researcher`+
  // (`viewer` is read-only). Two deliberate exceptions:
  //
  // - `POST /research/validate` is *stateless compute* (no record is written);
  //   it stays open so the public demo can run a validation without an account,
  //   exactly as before, and keeps its rate limit.
  // - Strategy lifecycle writes (`/strategies/{id}/transition|bury`) are gated
  //   at `approver` by the strategy module; skipping them here lets the refusal
  //   name the real requirement instead of the blanket `researcher` one.
  const strategyLifecycleWrite = /^\/api\/v1\/research\/strategies\/[^/]+\/(transition|bury)$/;
  app.use("/api/v1/research/*", async (c, next) => {
    // `/validate` is stateless compute (no records written), so it stays open for
    // the public demo page. Everything that persists evidence requires a session.
    const stateless = c.req.path.endsWith("/research/validate");
    if (stateless && c.req.method === "POST") {
      const decision = validationLimiter.check(clientKey(c.req.raw.headers));
      if (!decision.allowed) {
        c.header("retry-after", String(Math.ceil(decision.retryAfterMs / 1000)));
        return c.json(
          {
            error: {
              code: "RATE_LIMITED",
              message: "Too many validation runs. Try again shortly.",
            },
          },
          429,
        );
      }
    }
    if (c.req.method !== "GET" && !stateless && !c.get("user") && c.get("auth") !== null) {
      throw unauthorized("Sign in to modify research records");
    }
    // Authenticated writes need the researcher tier; the guard is a no-op on
    // `auth: null` boots, and strategy lifecycle writes are deferred above.
    if (c.req.method !== "GET" && !stateless && !strategyLifecycleWrite.test(c.req.path)) {
      await enforceRole(c, "researcher", { entity: "research" });
    }
    await next();
  });

  return app
    .openapi(validateRoute, async (c) => {
      const body = c.req.valid("json");
      const report = await executeValidation(
        c.get("db"),
        {
          symbol: body.symbol,
          fastPeriods: body.fastPeriods,
          slowPeriods: body.slowPeriods,
          folds: body.folds,
          capital: body.capital,
          calibrate: body.calibrate,
          // Omitted → the service defaults to stored history (`db`).
          dataSource: body.dataSource,
          // Omitted → the service reads the latest stored history (unchanged).
          asOf: body.asOf,
        },
        {},
        resolveLocale(c),
      );
      // `snapshot` is present only when an as-of run consulted a registered one;
      // JSON drops the undefined field, so the no-asOf response is unchanged.
      return c.json({ report, snapshot: report.snapshot }, 200);
    })
    .openapi(createSnapshotRoute, async (c) => {
      const body = c.req.valid("json");
      const { entries, unknown } = await resolveUniverse(c.get("db"), body.symbols);
      if (unknown.length > 0) {
        throw notFound(`Unknown instrument(s) for snapshot: ${unknown.join(", ")}`);
      }
      if (entries.length === 0) {
        throw unprocessable(
          "The requested universe contains no instruments; ingest instruments before freezing a snapshot.",
        );
      }

      const { snapshot, created } = await createSnapshot(c.get("db"), {
        asOf: body.asOf,
        symbols: entries.map((entry) => entry.symbol),
        note: body.note ?? null,
      });

      // Snapshots are evidence: the registration must be attributable, exactly
      // like a reproducibility-registry entry. Deduplicated calls are audited
      // too — each attempt to freeze a day is an event worth keeping.
      await appendAudit(c.get("db"), {
        actorId: c.get("user")?.id ?? null,
        action: "data.snapshot.create",
        entity: "data_snapshots",
        entityId: snapshot.id,
        requestId: c.get("requestId"),
        payload: {
          asOf: snapshot.asOf,
          universeHash: snapshot.universeHash,
          symbolsCount: snapshot.symbolsCount,
          barCount: snapshot.barCount,
          created,
        },
      });

      return c.json({ snapshot, created }, created ? 201 : 200);
    })
    .openapi(listSnapshotsRoute, async (c) => {
      const { asOf, limit } = c.req.valid("query");
      const snapshots = await listSnapshots(c.get("db"), { asOf, limit });
      return c.json({ snapshots }, 200);
    })
    .openapi(createHypothesisRoute, async (c) => {
      const body = c.req.valid("json");
      const hypothesis = await createHypothesisRecord(c.get("db"), {
        ...body,
        authorId: body.authorId ?? c.get("user")?.id ?? null,
      });
      return c.json({ hypothesis }, 201);
    })
    .openapi(listHypothesesRoute, async (c) => {
      const { status, limit, offset } = c.req.valid("query");
      const hypotheses = await listHypothesisRecords(c.get("db"), { status, limit, offset });
      return c.json({ hypotheses }, 200);
    })
    .openapi(getHypothesisRoute, async (c) => {
      const hypothesis = await getHypothesisOrThrow(c.get("db"), c.req.valid("param").id);
      return c.json({ hypothesis }, 200);
    })
    .openapi(updateHypothesisStatusRoute, async (c) => {
      const { status } = c.req.valid("json");
      const hypothesis = await changeHypothesisStatus(c.get("db"), c.req.valid("param").id, status);
      return c.json({ hypothesis }, 200);
    })
    .openapi(createExperimentRoute, async (c) => {
      const body = c.req.valid("json");
      const experiment = await createExperimentRecord(c.get("db"), body);
      return c.json({ experiment }, 201);
    })
    .openapi(listExperimentsRoute, async (c) => {
      const { hypothesisId } = c.req.valid("query");
      const experiments = await listExperimentRecords(c.get("db"), hypothesisId);
      return c.json({ experiments }, 200);
    })
    .openapi(getExperimentRoute, async (c) => {
      const detail = await getExperimentDetail(c.get("db"), c.req.valid("param").id);
      return c.json(detail, 200);
    })
    .openapi(appendTrialRoute, async (c) => {
      const body = c.req.valid("json");
      const trial = await appendExperimentTrial(c.get("db"), c.req.valid("param").id, body);
      return c.json({ trial, trialCount: trial.seq }, 201);
    })
    .openapi(validateExperimentRoute, async (c) => {
      const body = c.req.valid("json") ?? {};
      const result = await validateExperiment(
        c.get("db"),
        c.req.valid("param").id,
        body,
        { source: "human" },
        resolveLocale(c),
      );

      /**
       * Reproducibility + audit wiring. The trial is already persisted by the
       * service, so a bookkeeping failure must not turn a successful validation
       * into a 500 (the client would retry and double-count a trial). Log and
       * continue: the registry is recoverable from the trial, a duplicate is not.
       */
      try {
        await recordValidationEvidence(c.get("db"), {
          experimentId: c.req.valid("param").id,
          trial: result.trial,
          report: result.report,
          overrides: body,
          codeVersion: c.get("config").version,
          actorId: c.get("user")?.id ?? null,
          requestId: c.get("requestId"),
        });
      } catch (error) {
        c.get("logger").warn({ error }, "failed to record validation evidence");
      }

      return c.json(result, 200);
    })
    .openapi(recordGateRoute, async (c) => {
      requireActor(c);
      const body = c.req.valid("json");
      const gate = await recordExperimentGate(c.get("db"), {
        ...body,
        experimentId: c.req.valid("param").id,
        decidedBy: body.decidedBy ?? requireActor(c),
        decidedAt: body.decidedAt ?? new Date().toISOString(),
      });
      return c.json({ gate }, 201);
    });
}
