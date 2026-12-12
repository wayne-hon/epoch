import { OpenAPIHono } from "@hono/zod-openapi";
import { apiReference } from "@scalar/hono-api-reference";
import { compress } from "hono/compress";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { AppBindings, AppDependencies } from "./context";
import { docsReferenceConfig, localizeDocsPage } from "./lib/docs-page";
import { HttpError } from "./lib/errors";
import { resolveLocale } from "./lib/i18n";
import { localizeErrorMessage } from "./lib/messages";
import { localizeOpenApiDocument, OPENAPI_EN, openApiTagObjects } from "./lib/openapi-messages";
import { requestLogger, withDependencies } from "./middleware/context";
import { withSession } from "./middleware/session";
import { registerApiRoutes } from "./routes";

/**
 * Composes the HTTP application.
 *
 * Everything is injected — database, cache, auth, logger — so the same factory
 * serves the real server (`apps/api/src/index.ts`) and the in-memory test
 * harness. The returned type is the single source of truth for the end-to-end
 * typed client living in `apps/web`.
 */
export function createApp(deps: AppDependencies) {
  const app = new OpenAPIHono<AppBindings>({
    defaultHook: (result, c) => {
      if (result.success) return;
      return c.json(
        {
          error: {
            code: "VALIDATION_ERROR",
            message: localizeErrorMessage({
              code: "VALIDATION_ERROR",
              locale: resolveLocale(c),
              fallback: "Request validation failed",
            }),
            requestId: c.get("requestId"),
            details: result.error.issues,
          },
        },
        400,
      );
    },
  });

  app.use(
    "*",
    cors({
      origin: (origin) => (deps.config.trustedOrigins.includes(origin) ? origin : ""),
      credentials: true,
      allowMethods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      allowHeaders: ["Content-Type", "Authorization", "x-request-id"],
      exposeHeaders: ["x-request-id"],
      maxAge: 86_400,
    }),
  );
  app.use(
    "*",
    compress({
      // JSON payloads dominate (/instruments 200 ≈ 130KB, /indicators ≈ 190KB);
      // gzip takes them to ~10-15%% of the wire size. Small bodies stay uncompressed
      // because the header cost outweighs the win.
      encoding: "gzip",
    }),
  );
  app.use("*", withDependencies(deps));
  app.use("*", requestLogger());
  app.use("*", withSession());

  const auth = deps.auth;
  if (auth) {
    app.on(["GET", "POST"], "/api/auth/*", (c) => auth.handler(c.req.raw));
  }

  const withAgent = registerApiRoutes(app);

  /**
   * Bilingual OpenAPI document.
   *
   * English is the source language and lives on the route contracts. The
   * document is generated per request (cheap: it only reflects the registry)
   * and then rewritten for `zh` from the `operationId`-keyed overlay in
   * `lib/openapi-messages.ts`. Serving this through a handler instead of
   * `doc31()` is what makes `?lang=` possible; the route still returns the same
   * OpenAPI 3.1 contract at the same path.
   */
  const openApiConfig = {
    openapi: "3.1.0" as const,
    info: {
      title: OPENAPI_EN.title,
      version: deps.config.version,
      description: OPENAPI_EN.description,
    },
    servers: [{ url: deps.config.apiUrl }],
    tags: openApiTagObjects("en"),
  };

  withAgent.get("/openapi.json", (c) =>
    c.json(
      localizeOpenApiDocument(withAgent.getOpenAPI31Document(openApiConfig), resolveLocale(c)),
    ),
  );

  /**
   * Scalar renders a full HTML document; the language is resolved per request,
   * the spec URL carries `?lang=`, and the switcher is injected after rendering
   * (Scalar has no body-HTML slot). See `lib/docs-page.ts`.
   */
  const docsPage = apiReference<AppBindings>((c) => docsReferenceConfig(resolveLocale(c)));
  withAgent.get("/docs", async (c) => {
    const locale = resolveLocale(c);
    const response = await docsPage(c, async () => {});
    if (!response) return c.text("API reference is unavailable.", 500);
    return c.html(localizeDocsPage(await response.text(), locale));
  });

  withAgent.notFound((c) => {
    const method = c.req.method;
    const path = new URL(c.req.url).pathname;
    return c.json(
      {
        error: {
          code: "NOT_FOUND",
          message: localizeErrorMessage({
            code: "NOT_FOUND",
            locale: resolveLocale(c),
            fallback: `No route for ${method} ${path}`,
            params: { detail: `${method} ${path}` },
          }),
          requestId: c.get("requestId"),
        },
      },
      404,
    );
  });

  withAgent.onError((error, c) => {
    const requestId = c.get("requestId") ?? "unknown";
    const locale = resolveLocale(c);
    /**
     * Hono raises `HTTPException` for transport-level problems such as malformed
     * JSON. Mapping it to 500 would tell clients "our bug" instead of "your
     * body"; pass its own status through.
     */
    if (error instanceof HTTPException) {
      const code = error.status === 400 ? "VALIDATION_ERROR" : "HTTP_ERROR";
      return c.json(
        {
          error: {
            code,
            message: localizeErrorMessage({
              code,
              locale,
              fallback: error.message || "Request could not be processed",
            }),
            requestId,
          },
        },
        error.status,
      );
    }
    if (error instanceof HttpError) {
      return c.json(
        {
          error: {
            code: error.code,
            message: localizeErrorMessage({
              code: error.code,
              locale,
              fallback: error.message,
              details: error.details,
            }),
            requestId,
            details: error.details,
          },
        },
        error.status as ContentfulStatusCode,
      );
    }

    c.get("logger").error({ error }, "unhandled request error");
    return c.json(
      {
        error: {
          code: "INTERNAL_SERVER_ERROR",
          message: localizeErrorMessage({
            code: "INTERNAL_SERVER_ERROR",
            locale,
            fallback: "Unexpected server error",
          }),
          requestId,
        },
      },
      500,
    );
  });

  return withAgent;
}

export type AppType = ReturnType<typeof createApp>;
