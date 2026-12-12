PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_instruments` (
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
	CONSTRAINT "instruments_asset_class_check" CHECK("asset_class" in ('equity', 'etf', 'fund', 'futures', 'index', 'crypto', 'fx'))
);
--> statement-breakpoint
INSERT INTO `__new_instruments`("id", "symbol", "name", "market", "exchange", "board", "currency", "asset_class", "sector", "country", "shares_outstanding", "lot_size", "price_limit_pct", "description", "created_at", "updated_at") SELECT "id", "symbol", "name", "market", "exchange", "board", "currency", "asset_class", "sector", "country", "shares_outstanding", "lot_size", "price_limit_pct", "description", "created_at", "updated_at" FROM `instruments`;--> statement-breakpoint
DROP TABLE `instruments`;--> statement-breakpoint
ALTER TABLE `__new_instruments` RENAME TO `instruments`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `instruments_symbol_unique` ON `instruments` (`symbol`);--> statement-breakpoint
CREATE INDEX `instruments_asset_class_idx` ON `instruments` (`asset_class`);--> statement-breakpoint
CREATE INDEX `instruments_market_idx` ON `instruments` (`market`);--> statement-breakpoint
CREATE INDEX `instruments_sector_idx` ON `instruments` (`sector`);