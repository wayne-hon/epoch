import { createHash, timingSafeEqual } from "node:crypto";
import { appendAudit } from "@epoch/db";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { AppBindings } from "../context";
import { readMcpToken } from "../env";
import { HttpError } from "../lib/errors";
import { resolveLocale } from "../lib/i18n";
import { enforceRole } from "../middleware/roles";
import {
  findTool,
  MCP_TOOLS,
  type McpEffect,
  type McpExecution,
  type McpTool,
  McpToolError,
  type ToolContext,
} from "./catalog";

/**
 * MCP (Model Context Protocol) server: JSON-RPC 2.0 over HTTP.
 *
 * The transport is deliberately boring — one `POST` endpoint, one JSON-RPC
 * envelope per call, no SSE — because the thing being exposed is a *catalog of
 * actions*, not a chat session. External AI clients (Claude, Cursor, …) connect
 * with a URL and, in production, a bearer token; every action they may call is
 * declared in `mcp/catalog.ts` with its JSON Schema and side-effect tags.
 *
 * Protocol methods: `initialize`, `ping`, `tools/list`, `tools/call`. JSON-RPC
 * notifications (requests without an `id`, e.g. `notifications/initialized`) are
 * acknowledged with `202 Accepted` and an empty body, as the spec requires.
 *
 * Authentication is transport-level and deliberate:
 *
 * - `MCP_TOKEN` configured → every request needs `Authorization: Bearer <token>`
 *   (constant-time comparison below); sessions are not consulted at all, so a
 *   leaked browser cookie cannot drive the machine surface;
 * - `MCP_TOKEN` absent → the browser session is used (401 without one when an
 *   auth provider is configured; an `auth: null` dev/test boot is trusted, the
 *   same rule the role middleware applies everywhere else).
 *
 * Writes are gated one level deeper: a `tools/call` whose action declares the
 * `write` effect needs the bearer token, or an `approver`+ session
 * ({@link enforceRole}, so the denial is audited as `auth.role_denied`).
 *
 * Every `tools/call` attempt — success, unknown tool, invalid arguments, denied
 * write, tool failure — appends one `mcp.call` audit row. The payload carries
 * the action name, effects, outcome and sizes, never the argument *values* (a
 * symbol or a token must not end up in the evidence store because someone
 * called a tool).
 */

export const MCP_SERVER_NAME = "epoch-mcp";
export const MCP_SERVER_TITLE = "Epoch market intelligence";

/** Latest protocol revision this server speaks. */
export const MCP_LATEST_PROTOCOL_VERSION = "2025-06-18";
/** Revisions accepted in `initialize`; anything else falls back to the latest. */
export const MCP_SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = [
  "2024-11-05",
  "2025-03-26",
  "2025-06-18",
];

/** Human/AI-readable hint served in the `initialize` result. */
const MCP_INSTRUCTIONS = [
  "Epoch exposes a curated market-data and research catalog over MCP.",
  "Read actions are safe to call freely; actions tagged `write` persist a record and require an approver session or the bearer token.",
  "Every result is a JSON document with the same shapes the Epoch REST API returns; degradable blocks use {status:'ok'|'unavailable',data?,note?}.",
  "changePercent fields are ratios (0.0188 = +1.88%); volumes are shares, amounts are CNY.",
].join(" ");

/** One JSON-RPC id as the spec allows it. */
type JsonRpcId = string | number | null;

/** Unified error shape used by every failing surface (HTTP and JSON-RPC). */
export interface McpErrorEnvelope {
  readonly code: string;
  readonly message: string;
  readonly execution: McpExecution;
  readonly effects: readonly McpEffect[];
}

/** Minimal structural view of the app, so the server can dispatch internally. */
export interface McpDispatcher {
  request(input: string): Promise<Response>;
}

export interface CreateMcpHandlerOptions {
  /** Same-origin dispatcher used by handlers that reuse the REST routes. */
  readonly dispatch: McpDispatcher;
}

/**
 * Transport-level MCP failure (bad request, missing token, denied write).
 *
 * The route wrapper turns it into `{ error: { code, message, execution, effects,
 * requestId } }` with the carried HTTP status instead of the generic REST
 * envelope, so MCP clients get the unified four-field error contract.
 */
export class McpTransportError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly execution: McpExecution = "transport",
    readonly effects: readonly McpEffect[] = [],
  ) {
    super(message);
    this.name = "McpTransportError";
  }
}

/** Who is calling: a machine token, a browser session, or a trusted dev boot. */
type McpIdentity =
  | { readonly kind: "token"; readonly tokenId: string; readonly actor: string }
  | { readonly kind: "session"; readonly userId: string; readonly actor: string }
  | { readonly kind: "trusted"; readonly actor: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Constant-time Bearer comparison (same contract as the datasource admin token).
 *
 * A wrong token and a missing token both yield `false`, and the length-mismatch
 * branch still performs one comparison so the fast path does not leak the
 * expected token length.
 */
export function bearerMatches(header: string | undefined, expected: string): boolean {
  if (!header) return false;
  const provided = /^Bearer\s+(.+)$/i.exec(header.trim())?.[1]?.trim();
  if (!provided) return false;
  const expectedBytes = Buffer.from(expected, "utf8");
  const providedBytes = Buffer.from(provided, "utf8");
  if (providedBytes.length !== expectedBytes.length) {
    void timingSafeEqual(expectedBytes, expectedBytes);
    return false;
  }
  return timingSafeEqual(providedBytes, expectedBytes);
}

/**
 * Stable, non-reversible token id for the audit actor (`mcp:<tokenId>`).
 *
 * The token itself must never be stored: a hash prefix is enough to correlate
 * calls made with the same credential and cannot be replayed.
 */
export function tokenIdOf(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex").slice(0, 12);
}

/** Resolves the caller's identity, or refuses the request. */
function resolveIdentity(c: Context<AppBindings>): McpIdentity {
  const expected = readMcpToken();
  if (expected !== undefined) {
    if (!bearerMatches(c.req.header("authorization"), expected)) {
      throw new McpTransportError(
        401,
        "UNAUTHORIZED",
        "A valid MCP bearer token is required (Authorization: Bearer <MCP_TOKEN>).",
        "authorization",
      );
    }
    const tokenId = tokenIdOf(expected);
    return { kind: "token", tokenId, actor: `mcp:token:${tokenId}` };
  }

  if (c.get("auth") !== null) {
    const user = c.get("user");
    if (!user) {
      throw new McpTransportError(
        401,
        "UNAUTHORIZED",
        "Sign in to use the MCP endpoint, or configure MCP_TOKEN for machine access.",
        "authorization",
      );
    }
    return { kind: "session", userId: user.id, actor: `mcp:user:${user.id}` };
  }

  // No auth provider (dev/test): the same "trusted environment" rule the role
  // middleware applies. Never true for a production boot, which requires auth.
  return { kind: "trusted", actor: "mcp:anonymous" };
}

function httpErrorBody(
  error: McpErrorEnvelope,
  requestId: string | undefined,
): { error: McpErrorEnvelope & { requestId?: string } } {
  return { error: requestId === undefined ? error : { ...error, requestId } };
}

function rpcResult(id: JsonRpcId, result: unknown) {
  return { jsonrpc: "2.0" as const, id, result };
}

function rpcError(
  id: JsonRpcId,
  code: number,
  message: string,
  data: McpErrorEnvelope & Record<string, unknown>,
) {
  return { jsonrpc: "2.0" as const, id, error: { code, message, data } };
}

/** Bridges one REST call into the tool world: parsed JSON, or a typed failure. */
function createRestBridge(dispatcher: McpDispatcher): (path: string) => Promise<unknown> {
  return async (path: string) => {
    const response = await dispatcher.request(path);
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    if (!response.ok) {
      const failure = isRecord(body) && isRecord(body.error) ? body.error : null;
      const code =
        failure && typeof failure.code === "string" ? failure.code : `HTTP_${response.status}`;
      const message =
        failure && typeof failure.message === "string"
          ? failure.message
          : `The underlying REST call failed with status ${response.status}.`;
      const execution: McpExecution =
        response.status === 400
          ? "validation"
          : response.status === 401 || response.status === 403
            ? "authorization"
            : "tool";
      throw new McpToolError(code, message, execution);
    }
    if (body === null) {
      throw new McpToolError(
        "INVALID_RESPONSE",
        "The underlying REST call did not return a JSON body.",
        "internal",
      );
    }
    return body;
  };
}

interface CallAuditInput {
  readonly name: string;
  readonly effects: readonly McpEffect[];
  readonly ok: boolean;
  readonly code?: string;
  readonly startedAt: number;
  readonly resultBytes?: number;
  readonly argKeys?: readonly string[];
}

/**
 * Appends one `mcp.call` audit row. Best-effort by design: an audit write that
 * fails is logged and never turns a successful tool call into a failure.
 */
async function auditCall(
  c: Context<AppBindings>,
  identity: McpIdentity,
  input: CallAuditInput,
): Promise<void> {
  try {
    await appendAudit(c.get("db"), {
      actorId: identity.actor,
      action: "mcp.call",
      entity: "mcp",
      entityId: input.name,
      requestId: c.get("requestId"),
      payload: {
        name: input.name,
        effects: [...input.effects],
        // `actorKind` names the authentication path without repeating the id.
        actorKind: identity.kind,
        ok: input.ok,
        ...(input.code === undefined ? {} : { code: input.code }),
        durationMs: Date.now() - input.startedAt,
        ...(input.resultBytes === undefined ? {} : { resultBytes: input.resultBytes }),
        // Argument *names* are useful evidence; argument values are not stored.
        ...(input.argKeys === undefined ? {} : { argKeys: [...input.argKeys].slice(0, 20) }),
      },
    });
  } catch (error) {
    c.get("logger").warn({ error }, "failed to record mcp.call audit entry");
  }
}

/** Maps a handler failure onto the unified error envelope. */
function toToolFailure(error: unknown, tool: McpTool): McpErrorEnvelope & Record<string, unknown> {
  if (error instanceof McpToolError) {
    return {
      code: error.code,
      message: error.message,
      execution: error.execution,
      effects: [...tool.effects],
    };
  }
  if (error instanceof HttpError) {
    return {
      code: error.code,
      message: error.message,
      execution: "tool",
      effects: [...tool.effects],
      ...(error.details === undefined ? {} : { details: error.details }),
    };
  }
  return {
    code: "TOOL_ERROR",
    message: "The tool could not complete the request.",
    execution: "tool",
    effects: [...tool.effects],
  };
}

function initializeResult(params: Record<string, unknown> | undefined, version: string) {
  const requested =
    typeof params?.protocolVersion === "string" ? params.protocolVersion : undefined;
  const protocolVersion =
    requested !== undefined && MCP_SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
      ? requested
      : MCP_LATEST_PROTOCOL_VERSION;
  return {
    protocolVersion,
    capabilities: { tools: { listChanged: false } },
    serverInfo: { name: MCP_SERVER_NAME, title: MCP_SERVER_TITLE, version },
    instructions: MCP_INSTRUCTIONS,
  };
}

/** `tools/list` entries; the side-effect tags ride in `annotations.effects`. */
function listTools() {
  return MCP_TOOLS.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    annotations: { effects: [...tool.effects] },
  }));
}

async function handleToolsCall(
  c: Context<AppBindings>,
  identity: McpIdentity,
  id: JsonRpcId,
  params: Record<string, unknown> | undefined,
  rest: (path: string) => Promise<unknown>,
): Promise<Response> {
  if (!isRecord(params) || typeof params.name !== "string" || params.name.trim().length === 0) {
    return c.json(
      rpcError(id, -32602, "tools/call requires a params.name string", {
        code: "INVALID_PARAMS",
        message: "tools/call requires a params.name string",
        execution: "validation",
        effects: [],
      }),
      200,
    );
  }

  const name = params.name.trim().slice(0, 120);
  const startedAt = Date.now();
  const tool = findTool(name);
  if (!tool) {
    await auditCall(c, identity, {
      name,
      effects: [],
      ok: false,
      code: "UNKNOWN_TOOL",
      startedAt,
    });
    return c.json(
      rpcError(id, -32602, `Unknown tool "${name}"`, {
        code: "UNKNOWN_TOOL",
        message: `Unknown tool "${name}"; call tools/list to discover the catalog.`,
        execution: "validation",
        effects: [],
      }),
      200,
    );
  }

  /**
   * Write gate. A bearer token is a machine credential the operator handed out
   * on purpose, so it may write; a browser session must additionally be
   * `approver`+ (the same tier REST requires for gated mutations).
   */
  if (tool.effects.includes("write") && identity.kind !== "token") {
    try {
      await enforceRole(c, "approver", { entity: "mcp", action: `mcp.call:${tool.name}` });
    } catch (error) {
      const code = error instanceof HttpError ? error.code : "FORBIDDEN";
      const status = error instanceof HttpError ? error.status : 403;
      const message =
        error instanceof Error ? error.message : "This action requires a higher privilege.";
      await auditCall(c, identity, {
        name,
        effects: tool.effects,
        ok: false,
        code,
        startedAt,
      });
      // Transport-level refusal: the caller was authenticated but not entitled.
      // `effects` names what the refused call would have done.
      throw new McpTransportError(status, code, message, "authorization", tool.effects);
    }
  }

  const rawArguments = params.arguments ?? {};
  if (!isRecord(rawArguments)) {
    await auditCall(c, identity, {
      name,
      effects: tool.effects,
      ok: false,
      code: "INVALID_PARAMS",
      startedAt,
    });
    return c.json(
      rpcError(id, -32602, "params.arguments must be an object", {
        code: "INVALID_PARAMS",
        message: "params.arguments must be a JSON object.",
        execution: "validation",
        effects: [...tool.effects],
      }),
      200,
    );
  }

  const parsed = tool.schema.safeParse(rawArguments);
  if (!parsed.success) {
    const issues = parsed.error.issues.slice(0, 10).map((issue) => ({
      path: issue.path.map((segment) => String(segment)).join("."),
      message: issue.message,
    }));
    await auditCall(c, identity, {
      name,
      effects: tool.effects,
      ok: false,
      code: "INVALID_PARAMS",
      startedAt,
      argKeys: Object.keys(rawArguments),
    });
    return c.json(
      rpcError(id, -32602, `Invalid arguments for tool "${tool.name}"`, {
        code: "INVALID_PARAMS",
        message: `Invalid arguments for tool "${tool.name}".`,
        execution: "validation",
        effects: [...tool.effects],
        issues,
      }),
      200,
    );
  }

  const context: ToolContext = {
    db: c.get("db"),
    cache: c.get("cache"),
    locale: resolveLocale(c),
    version: c.get("config").version,
    requestId: c.get("requestId"),
    userId: identity.kind === "session" ? identity.userId : null,
    logger: c.get("logger"),
    rest,
  };

  let result: unknown;
  let failure: (McpErrorEnvelope & Record<string, unknown>) | undefined;
  try {
    result = await tool.handle(parsed.data, context);
  } catch (error) {
    failure = toToolFailure(error, tool);
    if (!(error instanceof McpToolError) && !(error instanceof HttpError)) {
      c.get("logger").error({ error, tool: tool.name }, "mcp tool failed unexpectedly");
    }
    result = failure;
  }

  const text = JSON.stringify(result ?? null);
  await auditCall(c, identity, {
    name,
    effects: tool.effects,
    ok: failure === undefined,
    ...(failure === undefined ? {} : { code: failure.code }),
    startedAt,
    resultBytes: text.length,
    argKeys: Object.keys(rawArguments),
  });

  const response: { content: Array<{ type: "text"; text: string }>; isError?: true } = {
    content: [{ type: "text", text }],
  };
  if (failure !== undefined) response.isError = true;
  return c.json(rpcResult(id, response), 200);
}

async function handleMcpRequest(
  c: Context<AppBindings>,
  options: CreateMcpHandlerOptions,
): Promise<Response> {
  const identity = resolveIdentity(c);
  const rest = createRestBridge(options.dispatch);

  let payload: unknown;
  try {
    payload = await c.req.json();
  } catch {
    throw new McpTransportError(
      400,
      "PARSE_ERROR",
      "Request body must be valid JSON.",
      "transport",
    );
  }
  if (Array.isArray(payload)) {
    throw new McpTransportError(
      400,
      "INVALID_REQUEST",
      "Batch JSON-RPC requests are not supported; send one request per POST.",
      "transport",
    );
  }
  if (
    !isRecord(payload) ||
    payload.jsonrpc !== "2.0" ||
    typeof payload.method !== "string" ||
    payload.method.length === 0
  ) {
    throw new McpTransportError(
      400,
      "INVALID_REQUEST",
      'Expected a JSON-RPC 2.0 request object with a "method" string.',
      "transport",
    );
  }

  const method = payload.method;
  const id: JsonRpcId =
    typeof payload.id === "string" || typeof payload.id === "number" ? payload.id : null;
  const params = isRecord(payload.params) ? payload.params : undefined;

  // Notifications carry no id: acknowledge without a JSON-RPC response. Unknown
  // methods on a notification are still silence, per the JSON-RPC spec.
  if (!Object.hasOwn(payload, "id")) {
    return c.body(null, 202);
  }

  switch (method) {
    case "initialize":
      return c.json(rpcResult(id, initializeResult(params, c.get("config").version)), 200);
    case "ping":
      return c.json(rpcResult(id, {}), 200);
    case "tools/list":
      return c.json(rpcResult(id, { tools: listTools() }), 200);
    case "tools/call":
      return handleToolsCall(c, identity, id, params, rest);
    default:
      return c.json(
        rpcError(id, -32601, `Method not found: ${method}`, {
          code: "METHOD_NOT_FOUND",
          message: `Method not found: ${method}`,
          execution: "transport",
          effects: [],
        }),
        200,
      );
  }
}

/**
 * Builds the Hono handler for `POST /api/v1/mcp`.
 *
 * Transport failures become HTTP statuses with the unified error envelope;
 * protocol/tool failures stay inside the JSON-RPC envelope with HTTP 200, which
 * is what MCP clients expect (they surface `isError` themselves).
 */
export function createMcpHandler(options: CreateMcpHandlerOptions) {
  return async (c: Context<AppBindings>): Promise<Response> => {
    try {
      return await handleMcpRequest(c, options);
    } catch (error) {
      const requestId = c.get("requestId");
      if (error instanceof McpTransportError) {
        return c.json(
          httpErrorBody(
            {
              code: error.code,
              message: error.message,
              execution: error.execution,
              effects: [...error.effects],
            },
            requestId,
          ),
          error.status as ContentfulStatusCode,
        );
      }
      if (error instanceof HttpError) {
        const execution: McpExecution =
          error.status === 401 || error.status === 403 ? "authorization" : "transport";
        return c.json(
          httpErrorBody(
            { code: error.code, message: error.message, execution, effects: [] },
            requestId,
          ),
          error.status as ContentfulStatusCode,
        );
      }
      c.get("logger").error({ error }, "unhandled MCP request error");
      return c.json(
        httpErrorBody(
          {
            code: "INTERNAL_ERROR",
            message: "Unexpected server error",
            execution: "internal",
            effects: [],
          },
          requestId,
        ),
        500,
      );
    }
  };
}
