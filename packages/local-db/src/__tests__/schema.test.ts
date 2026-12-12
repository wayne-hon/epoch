import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { initializeSchema, LOCAL_SCHEMA_VERSION, localSchemaSql, openLocalDb } from "../open";
import { generateSchemaSql } from "../schema/generate";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../../..");
const baselinePath = resolve(repoRoot, "packages/db/drizzle/0000_pink_wilson_fisk.sql");

function tableRows(db: DatabaseSync, table: string): Array<Record<string, unknown>> {
  return db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .map((row) => ({ ...row }));
}

function tableNames(db: DatabaseSync): string[] {
  return db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all()
    .map((row) => String(row.name));
}

/** Columns to compare for drift: name/type/notnull/default/pk, in declaration order. */
function comparableColumns(rows: Array<Record<string, unknown>>): unknown[] {
  return rows.map((row) => ({
    cid: row.cid,
    name: row.name,
    type: row.type,
    notnull: row.notnull,
    dflt_value: row.dflt_value,
    pk: row.pk,
  }));
}

describe("edge schema", () => {
  it("is generated from the main-DB baseline with no drift", () => {
    const baseline = readFileSync(baselinePath, "utf8");
    const generated = generateSchemaSql(baseline);
    expect(localSchemaSql()).toBe(generated);
  });

  it("contains exactly the tables the edge needs", () => {
    const db = openLocalDb();
    try {
      expect(tableNames(db)).toEqual(["candles", "instruments", "local_packs"]);
    } finally {
      db.close();
    }
  });

  it("keeps instruments and candles column-for-column identical to the main DB", () => {
    const baseline = readFileSync(baselinePath, "utf8");
    const main = new DatabaseSync(":memory:");
    const edge = openLocalDb();
    try {
      main.exec(baseline);
      for (const table of ["instruments", "candles"] as const) {
        expect({
          table,
          columns: comparableColumns(tableRows(edge, table)),
        }).toEqual({
          table,
          columns: comparableColumns(tableRows(main, table)),
        });
      }
    } finally {
      main.close();
      edge.close();
    }
  });

  it("keeps candles clustered WITHOUT ROWID on (instrument_id, interval, ts)", () => {
    const db = openLocalDb();
    try {
      const row = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'candles'")
        .get() as { sql?: string } | undefined;
      expect(row?.sql ?? "").toContain("WITHOUT ROWID");

      const primaryKey = tableRows(db, "candles")
        .filter((column) => Number(column.pk) > 0)
        .sort((left, right) => Number(left.pk) - Number(right.pk))
        .map((column) => column.name);
      expect(primaryKey).toEqual(["instrument_id", "interval", "ts"]);
    } finally {
      db.close();
    }
  });

  it("declares the local_packs contract with pack_id as primary key", () => {
    const db = openLocalDb();
    try {
      const columns = tableRows(db, "local_packs").map((column) => ({
        name: column.name,
        pk: column.pk,
      }));
      expect(columns).toEqual([
        { name: "pack_id", pk: 1 },
        { name: "sha256", pk: 0 },
        { name: "symbols", pk: 0 },
        { name: "as_of", pk: 0 },
        { name: "row_count", pk: 0 },
        { name: "bytes", pk: 0 },
        { name: "installed_at", pk: 0 },
      ]);
    } finally {
      db.close();
    }
  });

  it("initializes idempotently and records the schema version", () => {
    const db = openLocalDb();
    try {
      const version = db.prepare("PRAGMA user_version").get() as { user_version: number };
      expect(version.user_version).toBe(LOCAL_SCHEMA_VERSION);
      expect(initializeSchema(db)).toBe(false);
      expect(tableNames(db)).toEqual(["candles", "instruments", "local_packs"]);
    } finally {
      db.close();
    }
  });

  it("applies PRAGMAs on open (foreign keys on, WAL mode)", () => {
    const db = openLocalDb();
    try {
      expect(
        (db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys,
      ).toBe(1);
      const journal = db.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
      // In-memory databases cannot use WAL; they stay in "memory" mode.
      expect(["wal", "memory"]).toContain(String(journal.journal_mode).toLowerCase());
      expect((db.prepare("PRAGMA busy_timeout").get() as { timeout: number }).timeout).toBe(5000);
    } finally {
      db.close();
    }
  });
});
