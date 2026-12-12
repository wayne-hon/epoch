CREATE TABLE `auction_prints` (
	`instrument_id` text NOT NULL,
	`date` text NOT NULL,
	`session` text NOT NULL,
	`time` text NOT NULL,
	`price` real NOT NULL,
	`volume` real NOT NULL,
	`source` text DEFAULT 'biying' NOT NULL,
	`captured_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	PRIMARY KEY(`instrument_id`, `date`, `session`),
	FOREIGN KEY (`instrument_id`) REFERENCES `instruments`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `auction_prints_date_idx` ON `auction_prints` (`date`);