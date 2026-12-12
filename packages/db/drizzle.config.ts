import { defineConfig } from "drizzle-kit";

/**
 * SQLite baseline generator.
 *
 * `pnpm --filter @epoch/db db:generate` reads `src/schema/index.ts` and writes
 * the migration SQL + snapshots into `./drizzle`. The whole platform (server,
 * desktop, mobile) executes this same generated DDL; nobody hand-writes SQLite
 * schema (see `docs/design/database.md`).
 */
export default defineConfig({
  dialect: "sqlite",
  schema: "./src/schema/index.ts",
  out: "./drizzle",
  strict: true,
  verbose: true,
  dbCredentials: {
    url: process.env.DATABASE_URL?.replace(/^sqlite:(\/\/)?/, "") || "./.data/epoch.sqlite",
  },
});
