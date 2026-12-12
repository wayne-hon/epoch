-- GENERATED FILE — do not edit by hand.
--
-- Source of truth: packages/db/drizzle/0000_pink_wilson_fisk.sql, the single
-- main-DB SQLite baseline. The edge only needs `instruments` and `candles`;
-- their DDL is copied statement-for-statement from that baseline so column
-- names, types, defaults, CHECK constraints and the `WITHOUT ROWID`
-- clustering can never drift from the server. `local_packs` is edge-only.
--
-- Regenerate: pnpm --filter @epoch/local-db build:schema
-- Drift guard: src/__tests__/schema.test.ts regenerates and compares.

CREATE TABLE IF NOT EXISTS `instruments` (
	`id` text PRIMARY KEY NOT NULL,
	`symbol` text NOT NULL,
	`name` text NOT NULL,
	`market` text DEFAULT 'us' NOT NULL,
	`exchange` text NOT NULL,
	`board` text,
	`currency` text NOT NULL,
	`asset_class` text NOT NULL,
	`sector` text,
	`country` text,
	`shares_outstanding` integer,
	`lot_size` integer DEFAULT 1 NOT NULL,
	`price_limit_pct` real,
	`description` text,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	CONSTRAINT "instruments_asset_class_check" CHECK("asset_class" in ('equity', 'etf', 'index', 'crypto', 'fx'))
);

CREATE UNIQUE INDEX IF NOT EXISTS `instruments_symbol_unique` ON `instruments` (`symbol`);

CREATE INDEX IF NOT EXISTS `instruments_asset_class_idx` ON `instruments` (`asset_class`);

CREATE INDEX IF NOT EXISTS `instruments_market_idx` ON `instruments` (`market`);

CREATE INDEX IF NOT EXISTS `instruments_sector_idx` ON `instruments` (`sector`);

CREATE TABLE IF NOT EXISTS `candles` (
	`instrument_id` text NOT NULL,
	`interval` text NOT NULL,
	`ts` integer NOT NULL,
	`open` real NOT NULL,
	`high` real NOT NULL,
	`low` real NOT NULL,
	`close` real NOT NULL,
	`volume` real DEFAULT 0 NOT NULL,
	PRIMARY KEY(`instrument_id`, `interval`, `ts`),
	FOREIGN KEY (`instrument_id`) REFERENCES `instruments`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "candles_interval_check" CHECK("interval" in ('1h', '1d', '1w', '1M'))
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS `candles_interval_ts_idx` ON `candles` (`interval`,`ts`);

-- Edge-only bookkeeping: one row per installed pack, keyed by pack id and
-- content-addressed by sha256. Not generated from the main-DB baseline.
CREATE TABLE IF NOT EXISTS `local_packs` (
	`pack_id` text PRIMARY KEY NOT NULL,
	`sha256` text NOT NULL,
	`symbols` text NOT NULL,
	`as_of` text,
	`row_count` integer NOT NULL,
	`bytes` integer NOT NULL,
	`installed_at` integer NOT NULL
);
CREATE INDEX IF NOT EXISTS `local_packs_sha256_idx` ON `local_packs` (`sha256`);
