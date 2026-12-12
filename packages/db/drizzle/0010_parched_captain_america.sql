CREATE TABLE `instrument_daily_read_model` (
	`instrument_id` text PRIMARY KEY NOT NULL,
	`latest_ts` integer NOT NULL,
	`latest_open` real NOT NULL,
	`latest_high` real NOT NULL,
	`latest_low` real NOT NULL,
	`latest_close` real NOT NULL,
	`latest_volume` real NOT NULL,
	`prev_close` real,
	`prev_high` real,
	`prev_low` real,
	`prev_volume` real,
	`sparkline` text NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`instrument_id`) REFERENCES `instruments`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `instrument_daily_read_model_latest_ts_idx` ON `instrument_daily_read_model` (`latest_ts`);