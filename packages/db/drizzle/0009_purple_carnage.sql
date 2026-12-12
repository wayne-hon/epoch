CREATE TABLE `instrument_industries` (
	`symbol` text PRIMARY KEY NOT NULL,
	`industry` text NOT NULL,
	`industry_code` text NOT NULL,
	`sub_industry` text,
	`source` text NOT NULL,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL
);
--> statement-breakpoint
CREATE INDEX `instrument_industries_industry_idx` ON `instrument_industries` (`industry`);