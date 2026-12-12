CREATE TABLE `auction_book_snapshots` (
	`instrument_id` integer NOT NULL,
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
CREATE INDEX `auction_book_date_idx` ON `auction_book_snapshots` (`date`);