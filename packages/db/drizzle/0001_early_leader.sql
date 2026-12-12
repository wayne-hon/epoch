CREATE TABLE `audit_log` (
	`id` text PRIMARY KEY NOT NULL,
	`actor_id` text,
	`action` text NOT NULL,
	`entity` text NOT NULL,
	`entity_id` text,
	`payload` text,
	`request_id` text,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL
);
--> statement-breakpoint
CREATE INDEX `audit_log_entity_idx` ON `audit_log` (`entity`,`entity_id`);--> statement-breakpoint
CREATE INDEX `audit_log_action_idx` ON `audit_log` (`action`);--> statement-breakpoint
CREATE INDEX `audit_log_actor_idx` ON `audit_log` (`actor_id`);--> statement-breakpoint
CREATE INDEX `audit_log_created_idx` ON `audit_log` (`created_at`);--> statement-breakpoint
CREATE TABLE `experiment_registry` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`hypothesis_id` text,
	`experiment_id` text,
	`code_version` text NOT NULL,
	`config_hash` text NOT NULL,
	`data_as_of` text NOT NULL,
	`universe_snapshot` text NOT NULL,
	`seed` integer DEFAULT 0 NOT NULL,
	`config` text NOT NULL,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	FOREIGN KEY (`hypothesis_id`) REFERENCES `research_hypotheses`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`experiment_id`) REFERENCES `research_experiments`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `experiment_registry_triple_uq` ON `experiment_registry` (`config_hash`,`data_as_of`,`seed`);--> statement-breakpoint
CREATE UNIQUE INDEX `experiment_registry_run_id_uq` ON `experiment_registry` (`run_id`);--> statement-breakpoint
CREATE INDEX `experiment_registry_experiment_idx` ON `experiment_registry` (`experiment_id`);--> statement-breakpoint
CREATE INDEX `experiment_registry_hypothesis_idx` ON `experiment_registry` (`hypothesis_id`);--> statement-breakpoint
CREATE INDEX `experiment_registry_created_idx` ON `experiment_registry` (`created_at`);--> statement-breakpoint
CREATE TABLE `strategy_graveyard` (
	`strategy_id` text NOT NULL,
	`reason_code` text NOT NULL,
	`evidence` text NOT NULL,
	`retired_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	PRIMARY KEY(`strategy_id`, `reason_code`),
	CONSTRAINT "strategy_graveyard_reason_check" CHECK("reason_code" in ('data', 'logic', 'cost', 'luck'))
);
--> statement-breakpoint
CREATE INDEX `strategy_graveyard_reason_idx` ON `strategy_graveyard` (`reason_code`);--> statement-breakpoint
CREATE INDEX `strategy_graveyard_retired_idx` ON `strategy_graveyard` (`retired_at`);--> statement-breakpoint
CREATE TABLE `strategy_state` (
	`strategy_id` text PRIMARY KEY NOT NULL,
	`state` text DEFAULT 'draft' NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	`reason` text,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	CONSTRAINT "strategy_state_state_check" CHECK("state" in ('draft', 'probation', 'active', 'weighted', 'retired'))
);
--> statement-breakpoint
CREATE INDEX `strategy_state_state_idx` ON `strategy_state` (`state`);--> statement-breakpoint
CREATE INDEX `strategy_state_updated_idx` ON `strategy_state` (`updated_at`);