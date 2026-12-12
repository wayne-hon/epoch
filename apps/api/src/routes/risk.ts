import { appendAudit, getKillSwitch, setKillSwitch } from "@epoch/db";
import {
  checkRiskLimits,
  DEFAULT_RISK_LIMITS,
  evaluateCircuitBreakers,
  type PositionSnapshot,
} from "@epoch/quant";
import { createRoute } from "@hono/zod-openapi";
import type { MiddlewareHandler } from "hono";
import type { AppBindings } from "../context";
import {
  KillSwitchBodySchema,
  KillSwitchMutationResponseSchema,
  ResetKillSwitchBodySchema,
  RiskCheckBodySchema,
  RiskCheckResponseSchema,
  RiskStatusResponseSchema,
} from "../contracts";
import { createAlerter } from "../lib/alerts";
import { badRequest, unauthorized } from "../lib/errors";
import { enforceRole } from "../middleware/roles";
import { errorContent, jsonContent } from "./shared";
import type { ApiApp, Schema } from "./types";

/**
 * Risk runtime: global KILL SWITCH + pure pre-trade check.
 *
 * The switch is the platform's *manual, global* stop. It is deliberately not the
 * same thing as the circuit breakers in `@epoch/quant`:
 *
 * - circuit breakers are automatic, per-account, and derived from the account's
 *   own P&L/drawdown (`evaluateCircuitBreakers`);
 * - the KILL SWITCH is human, platform-wide, and persisted, so every write path
 *   can ask one question - "is the platform frozen?" - before mutating a book.
 *
 * Freezing requires a named actor **and** a reason; resetting requires a reason.
 * There is intentionally no automatic thaw endpoint: an agent cannot wait one
 * tick and un-freeze itself, and a crash/restart cannot silently clear it (the
 * state lives in `system_flags`, not in memory).
 *
 * Every accepted freeze/reset is appended to the audit log (`risk.kill` /
 * `risk.reset`). Blocked paper writes are audited at the paper middleware as
 * `risk.blocked`, so the log answers both "who stopped the platform" and "what
 * got refused while it was stopped".
 */

const getRiskRoute = createRoute({
  method: "get",
  path: "/api/v1/risk",
  tags: ["risk"],
  summary: "Current kill-switch state and the hard risk limits",
  description:
    "Returns the persisted KILL SWITCH state (`frozen`, `reason`, `since`, `actorId`), the hard limits in force (single name 5%, sector 15%, net exposure ±20% by default), and when the status was read. Requires a signed-in session when an auth provider is configured (`auth: null` local/demo boots are trusted).",
  operationId: "getRiskStatus",
  responses: {
    200: jsonContent(RiskStatusResponseSchema, "Risk status"),
    401: errorContent("Authentication required"),
  },
});

const killRoute = createRoute({
  method: "post",
  path: "/api/v1/risk/kill",
  tags: ["risk"],
  summary: "Freeze the platform (KILL SWITCH)",
  description:
    "Freezes every paper-book mutation until a manual reset. `reason` is required and recorded with the freeze; `actor` overrides the recorded operator id. Repeating the call while frozen is idempotent: it keeps the original `since` and returns `changed: false`. Writes the `risk.kill` audit entry.",
  operationId: "freezeRisk",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: KillSwitchBodySchema } },
    },
  },
  responses: {
    200: jsonContent(KillSwitchMutationResponseSchema, "Frozen state (or the existing freeze)"),
    400: errorContent("Missing/invalid reason"),
    401: errorContent("Authentication required"),
  },
});

const resetRoute = createRoute({
  method: "post",
  path: "/api/v1/risk/reset",
  tags: ["risk"],
  summary: "Re-arm the platform after a manual review",
  description:
    "Clears the KILL SWITCH. `reason` is mandatory so every thaw is attributable; the reset is recorded in the flag (`frozen: false`, the reset reason and actor) and in the `risk.reset` audit entry. Calling it while already armed is a no-op (`changed: false`). There is no automatic reset path.",
  operationId: "resetRisk",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: ResetKillSwitchBodySchema } },
    },
  },
  responses: {
    200: jsonContent(KillSwitchMutationResponseSchema, "Armed state (or the existing armed state)"),
    400: errorContent("Missing/invalid reason"),
    401: errorContent("Authentication required"),
  },
});

const checkRoute = createRoute({
  method: "post",
  path: "/api/v1/risk/check",
  tags: ["risk"],
  summary: "Check a snapshot against the hard limits and circuit breakers",
  description:
    "Pure calculation: reuses `checkRiskLimits` and `evaluateCircuitBreakers` from `@epoch/quant` and writes nothing. `ok` is true only when there is no limit violation and no circuit-breaker action; `actions` is the ordered escalation plan (`stop-new`/`halve`/`liquidate`) and `halted` says order flow must stop entirely. Ratios are decimal fractions (0.05 = 5%), and a non-positive NAV is reported as an `invalid-input` violation rather than rejected.",
  operationId: "checkRisk",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: RiskCheckBodySchema } },
    },
  },
  responses: {
    200: jsonContent(RiskCheckResponseSchema, "Risk check result"),
    400: errorContent("Invalid body"),
    401: errorContent("Authentication required"),
  },
});

export function registerRiskRoutes<S extends Schema, B extends string>(app: ApiApp<S, B>) {
  // The whole risk surface is privileged: it can stop every trading write, so a
  // configured deployment requires a session (local/demo boots with `auth: null`
  // are trusted, same policy as the rest of the write surface).
  const requireOperator: MiddlewareHandler<AppBindings> = async (c, next) => {
    if (!c.get("user") && c.get("auth") !== null) {
      throw unauthorized("Sign in to operate the risk controls");
    }
    await next();
  };
  app.use("/api/v1/risk", requireOperator);
  app.use("/api/v1/risk/*", requireOperator);

  return app
    .openapi(getRiskRoute, async (c) => {
      const killSwitch = await getKillSwitch(c.get("db"));
      return c.json(
        {
          killSwitch,
          limits: DEFAULT_RISK_LIMITS,
          checkedAt: new Date().toISOString(),
        },
        200,
      );
    })
    .openapi(killRoute, async (c) => {
      const body = c.req.valid("json");
      const db = c.get("db");
      // Freezing every write path is an operator action, not a research one.
      await enforceRole(c, "approver");
      // Audit actor follows the session; an auth-less boot records `system`, so
      // the entry still names something instead of a bare null.
      const auditActor = c.get("user")?.id ?? "system";
      const actorId = body.actor ?? c.get("user")?.id ?? "system";
      const current = await getKillSwitch(db);

      // Idempotent: a second freeze keeps the original instant, so "since" stays
      // the beginning of the freeze instead of drifting with retries.
      if (current.frozen) {
        await appendAudit(db, {
          actorId: auditActor,
          action: "risk.kill",
          entity: "risk",
          entityId: null,
          requestId: c.get("requestId"),
          payload: {
            reason: body.reason,
            actorId,
            changed: false,
            alreadyFrozenSince: current.since,
            activeReason: current.reason,
          },
        });
        return c.json({ killSwitch: current, changed: false }, 200);
      }

      const frozenAt = new Date();
      const killSwitch = await setKillSwitch(
        db,
        {
          frozen: true,
          reason: body.reason,
          actorId,
          since: frozenAt.toISOString(),
        },
        { updatedBy: actorId, reason: body.reason, updatedAt: frozenAt },
      );

      await appendAudit(db, {
        actorId: auditActor,
        action: "risk.kill",
        entity: "risk",
        entityId: null,
        requestId: c.get("requestId"),
        payload: {
          reason: body.reason,
          actorId,
          changed: true,
          since: killSwitch.since,
          previousReason: current.reason,
        },
      });

      // Alert the on-call channel: freezing the platform is exactly the kind of
      // event a human must see immediately, and delivery must not block the API.
      createAlerter({ log: (line) => c.get("logger").warn(line) }).send({
        event: "risk.kill_switch",
        severity: "critical",
        message: `Kill switch engaged: ${body.reason}`,
        context: { actorId, since: killSwitch.since },
      });

      return c.json({ killSwitch, changed: true }, 200);
    })
    .openapi(resetRoute, async (c) => {
      const body = c.req.valid("json");
      const db = c.get("db");
      await enforceRole(c, "approver");
      const actorId = c.get("user")?.id ?? "system";
      const current = await getKillSwitch(db);

      if (!current.frozen) {
        await appendAudit(db, {
          actorId,
          action: "risk.reset",
          entity: "risk",
          entityId: null,
          requestId: c.get("requestId"),
          payload: { reason: body.reason, actorId, changed: false, wasFrozen: false },
        });
        return c.json({ killSwitch: current, changed: false }, 200);
      }

      const resetAt = new Date();
      const killSwitch = await setKillSwitch(
        db,
        { frozen: false, reason: body.reason, actorId, since: null },
        { updatedBy: actorId, reason: body.reason, updatedAt: resetAt },
      );

      // The freeze being lifted is evidence; keep it in the audit payload because
      // the flag row only keeps the reset reason.
      await appendAudit(db, {
        actorId,
        action: "risk.reset",
        entity: "risk",
        entityId: null,
        requestId: c.get("requestId"),
        payload: {
          reason: body.reason,
          actorId,
          changed: true,
          frozenSince: current.since,
          frozenReason: current.reason,
          frozenBy: current.actorId,
        },
      });

      return c.json({ killSwitch, changed: true }, 200);
    })
    .openapi(checkRoute, async (c) => {
      const body = c.req.valid("json");
      // Pure, read-only: no DB read beyond what the request already carries, so a
      // preview cannot change the risk state it is previewing.
      const risk = checkRiskLimits({
        positions: body.positions as PositionSnapshot[],
        nav: body.nav,
        ...(body.sectorExposure === undefined ? {} : { sectorExposure: body.sectorExposure }),
        ...(body.netExposurePct === undefined ? {} : { netExposurePct: body.netExposurePct }),
      });

      let breakers: ReturnType<typeof evaluateCircuitBreakers>;
      try {
        breakers = evaluateCircuitBreakers({
          dailyPnlPct: body.dailyPnlPct ?? 0,
          drawdownPct: body.drawdownPct ?? 0,
        });
      } catch (error) {
        // `evaluateCircuitBreakers` throws on non-finite inputs; turn that into a
        // client error instead of a 500.
        throw badRequest(error instanceof RangeError ? error.message : "Invalid risk inputs");
      }

      return c.json(
        {
          ok: risk.ok && breakers.actions.length === 0 && !breakers.halted,
          violations: risk.violations,
          actions: breakers.actions,
          halted: breakers.halted,
        },
        200,
      );
    });
}
