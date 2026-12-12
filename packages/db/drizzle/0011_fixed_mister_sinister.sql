CREATE TABLE `job_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`job_id` text NOT NULL,
	`trigger` text NOT NULL,
	`status` text NOT NULL,
	`data_date` text,
	`started_at` integer NOT NULL,
	`finished_at` integer,
	`duration_ms` integer,
	`exit_code` integer,
	`summary` text,
	`error` text,
	`output_tail` text
);
--> statement-breakpoint
CREATE INDEX `job_runs_job_started_idx` ON `job_runs` (`job_id`,`started_at`);--> statement-breakpoint
CREATE INDEX `job_runs_status_idx` ON `job_runs` (`status`);--> statement-breakpoint
CREATE TABLE `job_state` (
	`job_id` text PRIMARY KEY NOT NULL,
	`last_status` text,
	`last_started_at` integer,
	`last_finished_at` integer,
	`last_data_date` text,
	`last_error` text,
	`next_due_at` integer
);
