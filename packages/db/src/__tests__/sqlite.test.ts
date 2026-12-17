import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { createDatabase } from "../client";
import { toInstrument } from "../repositories/instruments";
import { instruments, users } from "../schema";
import { resolveSqliteTarget } from "../sqlite/driver";

/**
 * Baseline migration and connection PRAGMA assertions.
 *
 * The domain tests (research/team) prove the repositories; this file
 * proves the infrastructure they sit on: the generated SQLite baseline creates
 * every table (including the hot `candles` table as `WITHOUT ROWID`), the
 * connection sets the PRAGMAs from docs/design/database.md, and the migration is
 * idempotent so `db:migrate` can run on every boot.
 */

const TEMP_DIRS: string[] = [];

function tempDatabasePath(): string {
  const directory = mkdtempSync(join(tmpdir(), "epoch-sqlite-test-"));
  TEMP_DIRS.push(directory);
  return join(directory, "epoch.sqlite");
}

async function scalar(handle: Awaited<ReturnType<typeof createDatabase>>, statement: string) {
  const rows = await handle.db.all<unknown[]>(sql.raw(statement));
  return rows[0]?.[0];
}

afterEach(() => {
  while (TEMP_DIRS.length > 0) {
    const directory = TEMP_DIRS.pop();
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
});

describe("sqlite baseline migration", () => {
  it("creates every domain table and declares candles WITHOUT ROWID", async () => {
    const handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
    try {
      expect(handle.driver).toBe("sqlite");
      expect(handle.describe()).toBe("sqlite://:memory:");
      await expect(handle.ping()).resolves.toBe(true);

      const rows = await handle.db.all<unknown[]>(
        sql`select name, sql from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name`,
      );
      const tables = rows.map((row) => String(row[0]));

      const domainTables = [
        "accounts",
        "agent_compactions",
        "agent_automations",
        "agent_messages",
        "agent_presets",
        "agent_sessions",
        "agent_workspaces",
        "agent_memories",
        "agent_files",
        "knowledge_notes",
        "agent_usage_events",
        "auction_book_snapshots",
        "auction_prints",
        "auction_subscriptions",
        "auction_flows",
        "system_plans",
        "feed_trace",
        "feed_subscriptions",
        "feed_deliveries",
        "short_plan_events",
        "audit_log",
        "candles",
        "daily_reviews",
        "data_snapshots",
        "experiment_registry",
        "instruments",
        "instrument_daily_read_model",
        "instrument_industries",
        "job_runs",
        "job_state",
        "paper_accounts",
        "paper_fills",
        "paper_nav",
        "portfolio_snapshots",
        "research_experiments",
        "research_gates",
        "research_hypotheses",
        "research_trials",
        "sessions",
        "strategy_gates",
        "strategy_graveyard",
        "strategy_state",
        "system_flags",
        "team_runs",
        "users",
        "verifications",
        "watchlist_items",
        "watchlists",
      ];
      for (const table of domainTables) expect(tables).toContain(table);
      // Every domain table plus the migration journal table.
      expect(tables).toHaveLength(domainTables.length + 1);
      expect(tables).toContain("__drizzle_migrations");

      const candlesDdl = String(rows.find((row) => row[0] === "candles")?.[1] ?? "").toUpperCase();
      expect(candlesDdl).toContain("WITHOUT ROWID");
      expect(candlesDdl).toContain("PRIMARY KEY");
      // Hot-table clustering key: (instrument_id, interval, ts).
      expect(candlesDdl).toContain("`INSTRUMENT_ID`, `INTERVAL`, `TS`");

      const indexRows = await handle.db.all<unknown[]>(
        sql`select name from sqlite_master where type = 'index' and name not like 'sqlite_%' order by name`,
      );
      const indexes = indexRows.map((row) => String(row[0]));
      // Include historical indexes so a future migration cannot silently drop them.
      expect(indexes).toHaveLength(76);
      for (const index of [
        "feed_deliveries_started",
        "agent_files_session_name",
        "knowledge_owner_updated",
        "knowledge_owner_claim",
        "agent_memory_session_note",
        "agent_usage_events_created_idx",
        "agent_usage_events_run_idx",
        "agent_usage_events_session_idx",
        "auction_book_date_idx",
        "auction_prints_date_idx",
        "audit_log_entity_idx",
        "candles_interval_ts_idx",
        "daily_reviews_date_author_uq",
        "experiment_registry_triple_uq",
        "experiment_registry_run_id_uq",
        "instruments_symbol_unique",
        "instrument_industries_industry_idx",
        "paper_accounts_strategy_idx",
        "paper_fills_account_date_idx",
        "paper_nav_date_idx",
        "portfolio_snapshots_as_of_name_uq",
        "portfolio_snapshots_as_of_idx",
        "portfolio_snapshots_created_idx",
        "research_trials_experiment_seq_idx",
        "sessions_token_unique",
        "strategy_graveyard_reason_idx",
        "strategy_gates_account_evaluated_idx",
        "strategy_gates_account_gate_day_idx",
        "strategy_gates_strategy_gate_created_idx",
        "strategy_state_state_idx",
        "team_runs_run_id_idx",
        "users_email_unique",
      ]) {
        expect(indexes).toContain(index);
      }
    } finally {
      await handle.close();
    }
  }, 30_000);

  it("sets every connection PRAGMA from docs/design/database.md", async () => {
    const path = tempDatabasePath();
    const handle = await createDatabase({ url: `sqlite://${path}`, migrate: true });
    try {
      expect(handle.describe()).toBe(`sqlite://${path}`);
      await expect(scalar(handle, "PRAGMA foreign_keys")).resolves.toBe(1);
      await expect(scalar(handle, "PRAGMA busy_timeout")).resolves.toBe(5000);
      await expect(scalar(handle, "PRAGMA cache_size")).resolves.toBe(-64000);
      await expect(scalar(handle, "PRAGMA temp_store")).resolves.toBe(2);
      await expect(scalar(handle, "PRAGMA mmap_size")).resolves.toBe(268435456);
      await expect(scalar(handle, "PRAGMA wal_autocheckpoint")).resolves.toBe(1000);
      const journalMode = String(await scalar(handle, "PRAGMA journal_mode")).toLowerCase();
      expect(journalMode).toBe("wal");
    } finally {
      await handle.close();
    }
  }, 30_000);

  it("is idempotent: re-running the migration records nothing twice", async () => {
    const handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
    try {
      await handle.migrate();
      const applied = await scalar(handle, "select count(*) from __drizzle_migrations");
      await handle.migrate();
      await handle.migrate();
      // Compared against the count after the first run, not a hard-coded number,
      // so adding a migration does not require editing this assertion.
      await expect(scalar(handle, "select count(*) from __drizzle_migrations")).resolves.toBe(
        applied,
      );
      expect(Number(applied)).toBeGreaterThan(0);
    } finally {
      await handle.close();
    }
  }, 30_000);

  it("maps SQLite types back to Date, boolean and ISO contract values", async () => {
    const handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
    try {
      const [user] = await handle.db
        .insert(users)
        .values({ id: "pragma-user", name: "Pragma", email: "pragma@example.com" })
        .returning();
      expect(user?.emailVerified).toBe(false);
      expect(user?.createdAt).toBeInstanceOf(Date);

      const [instrument] = await handle.db
        .insert(instruments)
        .values({
          symbol: "600519.SH",
          name: "贵州茅台",
          market: "cn",
          exchange: "SSE",
          currency: "CNY",
          assetClass: "equity",
        })
        .returning();
      expect(instrument?.createdAt).toBeInstanceOf(Date);
      // The repository contract still exposes ISO strings to apps/api.
      expect(instrument ? toInstrument(instrument).createdAt : null).toMatch(
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
      );
    } finally {
      await handle.close();
    }
  }, 30_000);
});

describe("database url parsing", () => {
  it("resolves in-memory and file targets", () => {
    expect(resolveSqliteTarget(":memory:")).toEqual({ kind: "memory", path: null });
    expect(resolveSqliteTarget("sqlite://:memory:")).toEqual({ kind: "memory", path: null });
    const relative = resolveSqliteTarget("sqlite://.data/epoch.sqlite");
    expect(relative.kind).toBe("file");
    expect(relative.path).toMatch(/\.data[\\/]epoch\.sqlite$/);
    expect(resolveSqliteTarget("sqlite://").path).toMatch(/epoch\.sqlite$/);
  });

  it("rejects the retired Postgres/PGlite URLs with an explicit message", async () => {
    await expect(createDatabase({ url: "pglite://memory" })).rejects.toThrow(/PGlite is retired/);
    await expect(
      createDatabase({ url: "postgres://epoch:epoch@localhost:5432/epoch" }),
    ).rejects.toThrow(/Postgres is retired/);
  });
});
