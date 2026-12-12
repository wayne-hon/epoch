CREATE TABLE `agent_automations` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text,
	`name` text NOT NULL,
	`kind` text NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`prompt` text NOT NULL,
	`preset_id` text,
	`schedule` text,
	`condition` text,
	`next_run_at` integer,
	`last_run_at` integer,
	`last_session_id` text,
	`last_status` text,
	`last_error` text,
	`condition_armed` integer DEFAULT false NOT NULL,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `agent_automations_user_idx` ON `agent_automations` (`user_id`);--> statement-breakpoint
CREATE INDEX `agent_automations_next_idx` ON `agent_automations` (`next_run_at`);