import type { SqliteRemoteDatabase } from "drizzle-orm/sqlite-proxy";
import type * as schema from "./schema";

/**
 * Driver-specific Drizzle handle.
 *
 * The Node.js server, scripts and tests open SQLite through `node:sqlite` +
 * `drizzle-orm/sqlite-proxy`; the desktop/mobile shells use their own native
 * SQLite drivers over the same generated DDL. Repositories depend on this base
 * type rather than a concrete driver, so swapping the transport does not change
 * a single repository signature.
 */
export type Db = SqliteRemoteDatabase<typeof schema>;
export type { schema };
