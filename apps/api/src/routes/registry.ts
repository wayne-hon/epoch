import { appendAudit, listRegistry, registerExperiment } from "@epoch/db";
import { createRoute } from "@hono/zod-openapi";
import {
  RegisterExperimentBodySchema,
  RegistryEntryResponseSchema,
  RegistryListQuerySchema,
  RegistryListResponseSchema,
} from "../contracts";
import { errorContent, jsonContent } from "./shared";
import type { ApiApp, Schema } from "./types";

/**
 * Reproducibility registry routes.
 *
 * `POST /api/v1/research/registry` is the explicit registration surface (a
 * notebook/CI runner can register a run it executed elsewhere). The implicit
 * surface — a successful validation registering its inputs — is not route-local
 * any more: it lives in `services/registry.ts` (`registerValidationEvidence` /
 * `recordValidationEvidence`) so the HTTP validate route and the agent
 * `run_validation` tool share one content-addressing implementation.
 */

const registerRoute = createRoute({
  method: "post",
  path: "/api/v1/research/registry",
  tags: ["research"],
  summary: "Register a reproducible experiment run",
  description:
    "Registers one run by its content address: `configHash` (sha256 of the canonical configuration; derived from `config` when omitted), `dataAsOf` (latest bar date the run could see) and `seed`. The triple is unique — re-registering the same inputs returns the original entry with `created: false` (HTTP 200) instead of creating a second row, so a re-run is idempotent and a duplicate discovery is impossible. `runId` is the caller's unique run identity and may be supplied by an external runner.",
  operationId: "registerExperimentRun",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: RegisterExperimentBodySchema } },
    },
  },
  responses: {
    201: jsonContent(RegistryEntryResponseSchema, "Newly registered run"),
    200: jsonContent(
      RegistryEntryResponseSchema,
      "The same content address was already registered",
    ),
    400: errorContent("Invalid body"),
  },
});

const listRoute = createRoute({
  method: "get",
  path: "/api/v1/research/registry",
  tags: ["research"],
  summary: "List registered runs, newest first",
  operationId: "listRegisteredExperiments",
  request: { query: RegistryListQuerySchema },
  responses: {
    200: jsonContent(RegistryListResponseSchema, "Registered runs"),
  },
});

export function registerRegistryRoutes<S extends Schema, B extends string>(app: ApiApp<S, B>) {
  return app
    .openapi(registerRoute, async (c) => {
      const body = c.req.valid("json");
      const { entry, created } = await registerExperiment(c.get("db"), {
        runId: body.runId,
        hypothesisId: body.hypothesisId,
        experimentId: body.experimentId,
        codeVersion: body.codeVersion,
        dataAsOf: body.dataAsOf,
        universeSnapshot: body.universeSnapshot,
        seed: body.seed,
        config: body.config,
        configHash: body.configHash,
      });

      // Registration is itself an auditable act: record who claimed the run.
      await appendAudit(c.get("db"), {
        actorId: c.get("user")?.id ?? null,
        action: "registry.register",
        entity: "experiment_registry",
        entityId: entry.id,
        requestId: c.get("requestId"),
        payload: {
          runId: entry.runId,
          configHash: entry.configHash,
          dataAsOf: entry.dataAsOf,
          seed: entry.seed,
          created,
        },
      });

      return c.json({ entry, created }, created ? 201 : 200);
    })
    .openapi(listRoute, async (c) => {
      const { experimentId, hypothesisId, limit, offset } = c.req.valid("query");
      const entries = await listRegistry(c.get("db"), {
        experimentId,
        hypothesisId,
        limit,
        offset,
      });
      return c.json({ entries }, 200);
    });
}
