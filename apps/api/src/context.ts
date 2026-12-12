import type { Auth, SessionUser } from "@epoch/auth";
import type { Db } from "@epoch/db";
import type { Logger } from "pino";
import type { AgentService } from "./agent/service";
import type { TtlCache } from "./lib/cache";

export interface AppConfig {
  version: string;
  apiUrl: string;
  webOrigin: string;
  trustedOrigins: string[];
}

export interface AppDependencies {
  db: Db;
  cache: TtlCache;
  auth: Auth | null;
  agent?: AgentService | null;
  config: AppConfig;
  logger: Logger;
}

/**
 * Hono context shared by every route.
 *
 * Dependencies are injected once at boot (and swapped in tests), so handlers
 * never reach for module-level singletons.
 */
export type AppBindings = {
  Variables: {
    requestId: string;
    logger: Logger;
    db: Db;
    cache: TtlCache;
    auth: Auth | null;
    agent: AgentService | null;
    config: AppConfig;
    user: SessionUser | null;
  };
};
