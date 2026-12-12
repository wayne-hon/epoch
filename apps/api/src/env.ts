import { createRequire } from "node:module";
import { z } from "zod";

const require = createRequire(import.meta.url);

/**
 * Version of the `@epoch/api` package, read at boot from its own `package.json`.
 *
 * This is the *last-resort* code version. A deployment should inject `BUILD_ID`
 * (CI build number / git sha) or `APP_VERSION`; those take precedence. Reading
 * the manifest here keeps local `pnpm dev` runs from recording an empty or
 * hard-coded version, which would make a registry entry non-reproducible.
 */
export const PACKAGE_VERSION: string = (() => {
  try {
    const manifest = require("../package.json") as { version?: unknown };
    const version = typeof manifest.version === "string" ? manifest.version.trim() : "";
    return version.length > 0 ? version : "0.0.0";
  } catch {
    return "0.0.0";
  }
})();

/**
 * Resolves the code version recorded next to every reproducibility-registry run.
 *
 * Priority is `BUILD_ID` → `APP_VERSION` → the package manifest version. A CI
 * build number is preferred because a semver package version does not change
 * between commits, so two different engine binaries would otherwise share one
 * `codeVersion`; the fallback keeps local/dev runs honest without extra config.
 */
export function resolveCodeVersion(input: {
  BUILD_ID?: string | undefined;
  APP_VERSION: string;
}): string {
  const buildId = input.BUILD_ID?.trim() ?? "";
  if (buildId.length > 0) return buildId;
  const appVersion = input.APP_VERSION.trim();
  return appVersion.length > 0 ? appVersion : PACKAGE_VERSION;
}

/** Blank environment variables mean "not injected", never "empty version". */
const blankToUndefined = (value: unknown) => {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
};

const asBoolean = (fallback: boolean) =>
  z
    .string()
    .optional()
    .transform((value) => (value == null ? fallback : value === "true" || value === "1"));

/**
 * Production-safe defaults: schema changes and demo seed data are a deployment
 * step, not a side effect of the API booting. `RUN_MIGRATIONS=true` /
 * `AUTO_SEED=true` in the environment still override these defaults explicitly.
 */
const isProduction = process.env.NODE_ENV === "production";

export const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),

  /**
   * Code version recorded with every reproducibility-registry run.
   *
   * `BUILD_ID` is the CI build number / git sha and wins when present;
   * `APP_VERSION` overrides the package manifest version for a release build.
   * See `docs/subsystems/sandbox-and-reproducibility.md` §3.
   */
  BUILD_ID: z.preprocess(blankToUndefined, z.string().optional()),
  APP_VERSION: z.preprocess(blankToUndefined, z.string().min(1).default(PACKAGE_VERSION)),

  API_PORT: z.coerce.number().int().min(1).max(65_535).default(4000),
  API_URL: z.url().default("http://localhost:4000"),
  WEB_ORIGIN: z.string().default("http://localhost:3000"),

  DATABASE_URL: z.string().default("sqlite://.data/epoch.sqlite"),
  RUN_MIGRATIONS: asBoolean(!isProduction),
  AUTO_SEED: asBoolean(!isProduction),

  /**
   * Explicit declaration of the feed that backs stored candles. Validation
   * resolves it to PIT capabilities; unknown values are treated as non-PIT
   * (fail-closed) instead of silently assuming point-in-time data.
   */
  DATA_PROVIDER: z.string().trim().min(1).default("synthetic"),

  BETTER_AUTH_SECRET: z.string().min(16).optional(),
  BETTER_AUTH_URL: z.url().optional(),

  /**
   * Bearer token for the MCP endpoint (`POST /api/v1/mcp`).
   *
   * When set, external MCP clients authenticate with
   * `Authorization: Bearer <MCP_TOKEN>` and the browser session is ignored; when
   * absent, the endpoint authenticates with the session cookie instead. Minimum
   * length is enforced because this single secret can drive every action in the
   * catalog (including the write-tagged ones) and cannot be rotated per user.
   *
   * The route reads it through {@link readMcpToken} on every request — env is a
   * per-deployment contract (like `DATASOURCE_ADMIN_TOKEN`), not a module-load
   * constant — while this schema entry is the boot-time validation of that
   * contract.
   */
  MCP_TOKEN: z.preprocess(
    blankToUndefined,
    z.string().min(16, "MCP_TOKEN must be at least 16 characters").optional(),
  ),

  AGENT_PROVIDER: z.enum(["mock", "openai"]).default("mock"),
  AGENT_DEFAULT_MARKET: z.string().min(1).default("cn"),
  AGENT_MODEL: z.string().default("gpt-4.1-mini"),
  AGENT_BASE_URL: z.url().default("https://api.openai.com/v1"),
  AGENT_API_KEY: z.string().optional(),
  AGENT_TEMPERATURE: z.coerce.number().min(0).max(2).optional(),
  AGENT_CONTEXT_WINDOW: z.coerce.number().int().min(2_000).default(128_000),
  AGENT_MAX_TOKENS: z.coerce.number().int().min(256).default(4_096),
  AGENT_MAX_TURNS: z.coerce.number().int().min(1).max(30).default(8),
  AGENT_AUTO_COMPACT: asBoolean(true),
  /**
   * Per-session token budget. 0 (the default) means unlimited: the demo
   * provider is free, so a hard cap would only surprise local users. Production
   * deployments set a positive value to bound spend per session.
   */
  AGENT_TOKEN_BUDGET: z.coerce.number().int().min(0).default(0),
  /** Optional fast-tier model for summarize/extract/classify role calls. */
  AGENT_FAST_MODEL: z.string().trim().min(1).optional(),
  /** Optional deep-tier model for reason/critique role calls. */
  AGENT_DEEP_MODEL: z.string().trim().min(1).optional(),
});

const DEV_SECRET = "epoch_dev_only_secret_change_me_please_32chars";

export type Env = z.infer<typeof EnvSchema> & {
  trustedOrigins: string[];
  authSecret: string;
  authUrl: string;
  /** `BUILD_ID ?? APP_VERSION`, the value the registry records. */
  codeVersion: string;
};

let cached: Env | null = null;

export function getEnv(): Env {
  if (cached) return cached;

  const parsed = EnvSchema.safeParse(process.env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid environment configuration: ${details}`);
  }

  const value = parsed.data;
  const authSecret = value.BETTER_AUTH_SECRET ?? DEV_SECRET;
  if (value.NODE_ENV === "production" && authSecret === DEV_SECRET) {
    throw new Error("BETTER_AUTH_SECRET must be set to a unique value in production");
  }

  cached = {
    ...value,
    codeVersion: resolveCodeVersion(value),
    authSecret,
    authUrl: value.BETTER_AUTH_URL ?? `http://localhost:${value.API_PORT}`,
    trustedOrigins: value.WEB_ORIGIN.split(",")
      .map((origin) => origin.trim())
      .filter(Boolean),
  };
  return cached;
}

/**
 * Reads the MCP bearer token for the current request.
 *
 * Deliberately not `getEnv()`: the token is an operational toggle that tests and
 * an operator rotating the credential flip without a fresh process (the same
 * rule `DATASOURCE_ADMIN_TOKEN` follows). A blank value means "token auth
 * disabled", never "empty secret", so a half-configured deployment falls back to
 * session auth instead of accepting `Authorization: Bearer ` with nothing.
 */
export function readMcpToken(source: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = source.MCP_TOKEN;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
