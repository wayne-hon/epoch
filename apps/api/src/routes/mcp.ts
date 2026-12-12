import type { Context } from "hono";
import type { AppBindings } from "../context";
import { createMcpHandler, type McpDispatcher } from "../mcp/server";
import type { ApiApp, Schema } from "./types";

/**
 * MCP endpoint registration (`POST /api/v1/mcp`, alias `POST /mcp`).
 *
 * A plain Hono route rather than an `openapi()` operation: the wire format is
 * JSON-RPC 2.0, not a REST resource, and it must not leak into the OpenAPI
 * document or the typed browser client in `apps/web`.
 *
 * The dispatcher is what lets `mcp/catalog.ts` reuse the REST routes that keep
 * their loaders private (quotes, intraday, minute bars, depth, pools, sectors):
 * a tool calls back into this same app with a same-origin path and receives the
 * exact response body the REST client would. The sub-request is anonymous by
 * construction (no cookie, no Authorization header is forwarded), which is
 * correct because those endpoints are public reads — the MCP transport already
 * authenticated the caller before any handler runs.
 */
export function registerMcpRoutes<S extends Schema, B extends string>(app: ApiApp<S, B>) {
  const dispatch: McpDispatcher = {
    request: async (input: string) => app.request(input),
  };
  const handler = createMcpHandler({ dispatch });

  const route = (c: Context<AppBindings>) => handler(c);

  /**
   * Registering a plain Hono route returns the base `Hono` type, which would
   * erase the OpenAPIHono accumulator the REST chain relies on. MCP is a
   * JSON-RPC transport rather than a REST resource, so it is intentionally
   * absent from the OpenAPI document and the typed browser client; the cast only
   * restores the accumulator type and has no runtime effect.
   */
  const withMcp = app.post("/api/v1/mcp", route).post("/mcp", route);
  return withMcp as unknown as ApiApp<S, B>;
}
