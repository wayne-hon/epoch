ALTER TABLE `knowledge_notes` ADD `evidence` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `knowledge_notes` ADD `scope` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `knowledge_notes` ADD `fingerprint` text;--> statement-breakpoint
CREATE UNIQUE INDEX `knowledge_owner_claim` ON `knowledge_notes` (`owner`,`fingerprint`);