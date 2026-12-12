import {
  appendAudit,
  appendPaperFill,
  createPaperAccount,
  getKillSwitch,
  getLatestStrategyGates,
  getPaperAccount,
  upsertPaperNav,
} from "@epoch/db";
import { createRoute } from "@hono/zod-openapi";
import { z } from "zod";
import {
  AppendPaperFillBodySchema,
  ApplyPaperGateBodySchema,
  ApplyPaperGateResponseSchema,
  CreatePaperAccountBodySchema,
  DerivePaperPortfolioBodySchema,
  DerivePaperPortfolioResponseSchema,
  PaperAccountDetailResponseSchema,
  PaperAccountResponseSchema,
  PaperFillResponseSchema,
  PaperNavResponseSchema,
  UpsertPaperNavBodySchema,
} from "../contracts";
import { HttpError, notFound, unauthorized } from "../lib/errors";
import { resolveLocale } from "../lib/i18n";
import { enforceRole } from "../middleware/roles";
import { applyPaperGate, evaluatePaperGates, loadPaperGateEvidence } from "../services/paper-gate";
import { deriveAndSavePortfolio } from "../services/portfolio-derive";
import { errorContent, jsonContent } from "./shared";
import type { ApiApp, Schema } from "./types";

/**
 * GATE 02/03 evidence API.
 *
 * The paper book is written by an operator (or the execution module) and read as
 * evidence: creating an account, upserting the daily NAV snapshot and appending
 * fills are the only raw-ledger mutations. `POST /apply-gate` then evaluates the
 * evidence, persists the verdict and (only when asked and passed) promotes the
 * tracked strategy; the detail read returns the recent window, both freshly
 * computed verdicts and the latest persisted ones, so a client can tell "would
 * pass today" from "was signed off and recorded".
 *
 * Writes require a session whenever an auth provider is configured (they create
 * attributable records); reads are public like the research ledger — this is
 * evidence, not secrets. P4 layers the role requirement on the writes: a
 * `viewer` cannot mutate the ledger, `researcher` and above can.
 */

const IdParamsSchema = z.object({ id: z.uuid() });

/**
 * Write paths that mutate a paper book and are therefore locked while the KILL
 * SWITCH is frozen: NAV upserts, fill appends, portfolio derivation and gate
 * application. Account creation is deliberately *not* locked - it registers a
 * book and writes no trading evidence - and reads never are.
 */
const LOCKED_PAPER_WRITE_PATH =
  /^\/api\/v1\/paper\/accounts\/([^/]+)\/(nav|fills|derive-portfolio|apply-gate)$/;

const createAccountRoute = createRoute({
  method: "post",
  path: "/api/v1/paper/accounts",
  tags: ["paper"],
  summary: "Create a paper-trading account for a strategy",
  description:
    "Registers the book GATE 02 is evaluated on: which strategy it tracks and the starting capital that anchors `pnlPct`. The account starts with an empty NAV series; `POST /accounts/{id}/nav` fills it one trading day at a time.",
  operationId: "createPaperAccount",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: CreatePaperAccountBodySchema } },
    },
  },
  responses: {
    201: jsonContent(PaperAccountResponseSchema, "Created paper account"),
    400: errorContent("Invalid body"),
    401: errorContent("Authentication required"),
    403: errorContent("Insufficient role: requires `researcher` or higher"),
  },
});

const upsertNavRoute = createRoute({
  method: "post",
  path: "/api/v1/paper/accounts/{id}/nav",
  tags: ["paper"],
  summary: "Write (or correct) one daily NAV observation",
  description:
    "`(accountId, date)` is the key: posting the same trading day again replaces that day's snapshot (a corrected close or amended mark) instead of appending a duplicate, so the series is one row per account per day. `cash` defaults to 0, `positionsValue` to `nav - cash`, and `pnlPct` to `nav / initialCapital - 1` when omitted.",
  operationId: "upsertPaperNav",
  request: {
    params: IdParamsSchema,
    body: {
      required: true,
      content: { "application/json": { schema: UpsertPaperNavBodySchema } },
    },
  },
  responses: {
    200: jsonContent(PaperNavResponseSchema, "Stored/updated NAV observation"),
    400: errorContent("Invalid body"),
    401: errorContent("Authentication required"),
    403: errorContent("Insufficient role: requires `researcher` or higher"),
    404: errorContent("Paper account not found"),
    423: errorContent("KILL SWITCH is frozen: paper writes are locked"),
  },
});

const appendFillRoute = createRoute({
  method: "post",
  path: "/api/v1/paper/accounts/{id}/fills",
  tags: ["paper"],
  summary: "Append one executed paper fill",
  description:
    "Fills are append-only evidence of execution: `notional` defaults to `qty × price` (send it explicitly when the effective notional differs) and `fee` records commission + slippage. The gate uses them to prove the strategy actually traded and to measure turnover.",
  operationId: "appendPaperFill",
  request: {
    params: IdParamsSchema,
    body: {
      required: true,
      content: { "application/json": { schema: AppendPaperFillBodySchema } },
    },
  },
  responses: {
    201: jsonContent(PaperFillResponseSchema, "Appended fill"),
    400: errorContent("Invalid body"),
    401: errorContent("Authentication required"),
    403: errorContent("Insufficient role: requires `researcher` or higher"),
    404: errorContent("Paper account not found"),
    423: errorContent("KILL SWITCH is frozen: paper writes are locked"),
  },
});

const applyGateRoute = createRoute({
  method: "post",
  path: "/api/v1/paper/accounts/{id}/apply-gate",
  tags: ["paper"],
  summary: "Evaluate GATE 02/03 and store the verdict (optionally promote)",
  description:
    "Recomputes the gate from the account's stored evidence (`evaluatePaperGate`), persists the verdict in `strategy_gates`, and writes a `paper.gate` audit entry. `gate` defaults to `paper` (GATE 02); `small_capital` evaluates GATE 03. `applyTransition: true` promotes the tracked strategy **only when the verdict is passed**: GATE 02 takes `probation → active`, GATE 03 takes `active → weighted`. A failed/pending verdict is stored but never demotes; a promotion from any other state is refused with 422 and the verdict is still kept as evidence. Re-evaluating the same gate on the same UTC day replaces that day's record in place (the record id is stable), so retries do not fork the ledger.",
  operationId: "applyPaperGate",
  request: {
    params: IdParamsSchema,
    // The body is optional: an empty POST evaluates GATE 02 and stores the
    // verdict without touching the strategy lifecycle.
    body: {
      required: false,
      content: { "application/json": { schema: ApplyPaperGateBodySchema } },
    },
  },
  responses: {
    200: jsonContent(
      ApplyPaperGateResponseSchema,
      "Stored gate verdict (and transition, when applied)",
    ),
    400: errorContent("Invalid body"),
    401: errorContent("Authentication required"),
    403: errorContent("Insufficient role: requires `researcher` or higher"),
    404: errorContent("Paper account not found"),
    423: errorContent("KILL SWITCH is frozen: paper writes are locked"),
    422: errorContent(
      "Promotion requested but not legal (gate not passed, or wrong current state)",
    ),
  },
});

const getAccountDetailRoute = createRoute({
  method: "get",
  path: "/api/v1/paper/accounts/{id}",
  tags: ["paper"],
  summary: "Paper account detail: recent NAV, fills and GATE 02/03 verdicts",
  description:
    "Returns the account plus the most recent 60 daily NAV observations (oldest first), the fills inside that window, and both gate evaluations recomputed from exactly those rows. Insufficient history is reported as `pending` (never `failed`), so a short series cannot masquerade as a rejection.",
  operationId: "getPaperAccountDetail",
  request: { params: IdParamsSchema },
  responses: {
    200: jsonContent(PaperAccountDetailResponseSchema, "Paper account evidence and gate verdicts"),
    404: errorContent("Paper account not found"),
  },
});

const derivePortfolioRoute = createRoute({
  method: "post",
  path: "/api/v1/paper/accounts/{id}/derive-portfolio",
  tags: ["paper"],
  summary: "Derive a portfolio snapshot from the account's fill ledger",
  description:
    'Replays the fills up to `asOf` into positions and cash, marks the holdings at a stored daily close, and upserts the result as the book `paper:<accountId>` (override with `name`). `pricing` defaults to `"asof"`: the mark is the newest close that had *arrived* by the as-of cut-off (`ts` and `ingestedAt` at or before that day\'s end, the same rule as `getCandles({ asOf })`), and the response\'s `pit` reports whether a `data_snapshot` was frozen for that day and how many bars were ingested late — either failing makes the run non-PIT and is spelled out in `warnings`. `pricing: "latest"` keeps the pre-PIT mark (newest bar regardless of ingest time) for comparison and returns no `pit`. A sell larger than the held quantity is skipped and reported as an error (shorting is not supported); a symbol with no stored close keeps its shares but gets no market value or weight, and NAV adds only the market value it knows. `(asOf, name)` is the key: a new day returns 201, re-deriving the same day replaces it and returns 200, so retries are safe.',
  operationId: "derivePaperPortfolio",
  request: {
    params: IdParamsSchema,
    body: {
      required: false,
      content: { "application/json": { schema: DerivePaperPortfolioBodySchema } },
    },
  },
  responses: {
    201: jsonContent(DerivePaperPortfolioResponseSchema, "Derived and stored a new snapshot"),
    200: jsonContent(DerivePaperPortfolioResponseSchema, "Replaced the snapshot for that day"),
    400: errorContent("Invalid body, no fills, or an inconsistent cash ledger"),
    401: errorContent("Authentication required"),
    403: errorContent("Insufficient role: requires `researcher` or higher"),
    404: errorContent("Paper account not found"),
    423: errorContent("KILL SWITCH is frozen: paper writes are locked"),
  },
});

export function registerPaperRoutes<S extends Schema, B extends string>(app: ApiApp<S, B>) {
  // Mutations create attributable evidence; reads stay public. Same policy as the
  // research ledger: a null `auth` (tests/local demo) means "no provider, no gate".
  //
  // The checks run in this order, each narrowing the next:
  //
  // 1. 401 UNAUTHORIZED - a provider is configured but the request has no session;
  // 2. 403 FORBIDDEN_ROLE - signed in, but below the `researcher` tier that paper
  //    writes need (a `viewer` is read-only);
  // 3. 423 KILL_SWITCH_ACTIVE - the caller *may* write, but the platform is frozen.
  //
  // Authorization before runtime state is deliberate: "you are not allowed to do
  // this" must not depend on (or leak) whether the switch is currently frozen.
  //
  // The KILL SWITCH is checked here rather than inside the services: freezing is a
  // runtime gate over the write surface, and the services stay unaware of it, so
  // an unfrozen request executes exactly the same code path as before. A frozen
  // write is refused with 423 LOCKED (the resource is locked, not malformed),
  // audited as `risk.blocked`, and must not have written anything.
  app.use("/api/v1/paper/*", async (c, next) => {
    if (c.req.method !== "GET" && !c.get("user") && c.get("auth") !== null) {
      throw unauthorized("Sign in to modify paper-trading evidence");
    }

    if (c.req.method !== "GET") {
      await enforceRole(c, "researcher", { entity: "paper" });

      const path = new URL(c.req.url).pathname;
      const locked = LOCKED_PAPER_WRITE_PATH.exec(path);
      if (locked) {
        const killSwitch = await getKillSwitch(c.get("db"));
        if (killSwitch.frozen) {
          const operation = locked[2] ?? "unknown";
          // Record the refusal before rejecting: "what was attempted while the
          // platform was frozen, by whom, and why" is exactly the evidence the
          // switch exists to produce.
          await appendAudit(c.get("db"), {
            actorId: c.get("user")?.id ?? "system",
            action: "risk.blocked",
            entity: "paper_account",
            entityId: locked[1] ?? null,
            requestId: c.get("requestId"),
            payload: {
              operation,
              method: c.req.method,
              path,
              killSwitchReason: killSwitch.reason,
              killSwitchSince: killSwitch.since,
              frozenBy: killSwitch.actorId,
            },
          });
          throw new HttpError(
            423,
            "KILL_SWITCH_ACTIVE",
            `KILL SWITCH 已冻结，paper 写入被拒绝：${killSwitch.reason ?? "未记录原因"}`,
          );
        }
      }
    }

    await next();
  });

  return app
    .openapi(createAccountRoute, async (c) => {
      const body = c.req.valid("json");
      const account = await createPaperAccount(c.get("db"), body);
      return c.json({ account }, 201);
    })
    .openapi(upsertNavRoute, async (c) => {
      const id = c.req.valid("param").id;
      const body = c.req.valid("json");
      const nav = await upsertPaperNav(c.get("db"), id, body);
      if (!nav) throw notFound(`Paper account ${id} not found`);
      return c.json({ nav }, 200);
    })
    .openapi(appendFillRoute, async (c) => {
      const id = c.req.valid("param").id;
      const body = c.req.valid("json");
      const fill = await appendPaperFill(c.get("db"), id, body);
      if (!fill) throw notFound(`Paper account ${id} not found`);
      return c.json({ fill }, 201);
    })
    .openapi(derivePortfolioRoute, async (c) => {
      const id = c.req.valid("param").id;
      // The body is optional: an empty POST derives today's book into the
      // account's default name.
      const body = c.req.valid("json");
      const result = await deriveAndSavePortfolio(
        c.get("db"),
        id,
        {
          ...(body?.asOf === undefined ? {} : { asOf: body.asOf }),
          ...(body?.name === undefined ? {} : { name: body.name }),
          ...(body?.pricing === undefined ? {} : { pricing: body.pricing }),
        },
        resolveLocale(c),
      );

      // Corpus-level evidence: which fills were replayed into which book, how it
      // was priced, and whether the day was created or corrected.
      await appendAudit(c.get("db"), {
        actorId: c.get("user")?.id ?? null,
        action: "portfolio.derive",
        entity: "portfolio",
        entityId: result.snapshot.id,
        requestId: c.get("requestId"),
        payload: {
          accountId: id,
          asOf: result.snapshot.asOf,
          name: result.snapshot.name,
          created: result.created,
          pricing: result.pricing,
          ...(result.pit ? { pit: result.pit } : {}),
          nav: result.snapshot.nav,
          cash: result.snapshot.cash,
          positions: result.snapshot.positions.length,
          warnings: result.warnings.length,
        },
      });

      const payload = {
        snapshot: result.snapshot,
        created: result.created,
        derived: result.derived,
        // Flat messages for display; `derived.warnings` keeps the structured form.
        warnings: result.warnings.map((warning) => warning.message),
        pricing: result.pricing,
        // Point-in-time evidence, present only for an as-of store read.
        ...(result.pit ? { pit: result.pit } : {}),
      };
      return result.created ? c.json(payload, 201) : c.json(payload, 200);
    })
    .openapi(applyGateRoute, async (c) => {
      const id = c.req.valid("param").id;
      const body = c.req.valid("json") ?? {};
      const result = await applyPaperGate(c.get("db"), id, {
        ...(body.gate === undefined ? {} : { gate: body.gate }),
        ...(body.applyTransition === undefined ? {} : { applyTransition: body.applyTransition }),
        actorId: c.get("user")?.id ?? null,
        requestId: c.get("requestId"),
      });
      if (!result) throw notFound(`Paper account ${id} not found`);

      const { record, transition } = result;
      return c.json(
        {
          gate: record.gate,
          status: record.status,
          strategyId: record.strategyId,
          metrics: record.metrics,
          checks: record.checks,
          reasons: record.reasons,
          recordId: record.id,
          evaluatedAt: record.evaluatedAt,
          evaluatedDay: record.evaluatedDay,
          ...(transition ? { transition } : {}),
        },
        200,
      );
    })
    .openapi(getAccountDetailRoute, async (c) => {
      const id = c.req.valid("param").id;
      const db = c.get("db");
      const account = await getPaperAccount(db, id);
      if (!account) throw notFound(`Paper account ${id} not found`);

      // The 60-day window is the gate input; the service owns the read so the
      // apply endpoint and this detail view judge exactly the same rows.
      const evidence = await loadPaperGateEvidence(db, id);
      const gates = evaluatePaperGates(evidence);
      // The persisted verdicts are separate from the freshly computed gates:
      // only a stored record is evidence a promotion can cite.
      const gateRecords = await getLatestStrategyGates(db, id);

      return c.json(
        {
          account,
          nav: evidence.nav,
          fills: evidence.fills,
          gates: { paper: gates.paper, smallCapital: gates.smallCapital },
          gateRecords,
        },
        200,
      );
    });
}
