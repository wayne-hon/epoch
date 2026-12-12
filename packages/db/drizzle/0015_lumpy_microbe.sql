PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_auction_book_snapshots` (
	`instrument_id` text NOT NULL,
	`date` text NOT NULL,
	`kind` text NOT NULL,
	`at` integer NOT NULL,
	`bid1_price` real,
	`bid1_volume` integer,
	`ask1_price` real,
	`ask1_volume` integer,
	`source` text DEFAULT 'biying' NOT NULL,
	PRIMARY KEY(`instrument_id`, `date`, `kind`, `at`),
	FOREIGN KEY (`instrument_id`) REFERENCES `instruments`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_auction_book_snapshots`("instrument_id", "date", "kind", "at", "bid1_price", "bid1_volume", "ask1_price", "ask1_volume", "source") SELECT "instrument_id", "date", "kind", "at", "bid1_price", "bid1_volume", "ask1_price", "ask1_volume", "source" FROM `auction_book_snapshots`;--> statement-breakpoint
DROP TABLE `auction_book_snapshots`;--> statement-breakpoint
ALTER TABLE `__new_auction_book_snapshots` RENAME TO `auction_book_snapshots`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `auction_book_date_idx` ON `auction_book_snapshots` (`date`);