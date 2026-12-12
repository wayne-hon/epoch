-- Baseline SQLite schema (drizzle-kit generated, dialect: sqlite).
--
-- One manual edit, deliberate: the `candles` hot table is declared
-- `WITHOUT ROWID` (docs/database.md §3) because its composite primary key
-- `(instrument_id, interval, ts)` is exactly the clustered access pattern.
-- drizzle-kit does not model `WITHOUT ROWID`, so the clause is appended by hand
-- here; `db:generate` compares the schema snapshot (not this file) and therefore
-- reports no drift. Any future desktop/mobile driver executes this same file.
CREATE TABLE `agent_compactions` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`summary` text NOT NULL,
	`tokens_before` integer NOT NULL,
	`messages_summarized` integer NOT NULL,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `agent_sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `agent_compactions_session_idx` ON `agent_compactions` (`session_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `agent_messages` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`seq` integer NOT NULL,
	`role` text NOT NULL,
	`payload` text NOT NULL,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `agent_sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `agent_messages_session_seq_idx` ON `agent_messages` (`session_id`,`seq`);--> statement-breakpoint
CREATE TABLE `agent_sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text,
	`title` text DEFAULT 'New analysis' NOT NULL,
	`model` text NOT NULL,
	`provider` text NOT NULL,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `agent_sessions_user_idx` ON `agent_sessions` (`user_id`,`updated_at`);--> statement-breakpoint
CREATE TABLE `accounts` (
	`id` text PRIMARY KEY NOT NULL,
	`account_id` text NOT NULL,
	`provider_id` text NOT NULL,
	`user_id` text NOT NULL,
	`access_token` text,
	`refresh_token` text,
	`id_token` text,
	`access_token_expires_at` integer,
	`refresh_token_expires_at` integer,
	`scope` text,
	`password` text,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `accounts_user_idx` ON `accounts` (`user_id`);--> statement-breakpoint
CREATE TABLE `sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`expires_at` integer NOT NULL,
	`token` text NOT NULL,
	`ip_address` text,
	`user_agent` text,
	`user_id` text NOT NULL,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sessions_token_unique` ON `sessions` (`token`);--> statement-breakpoint
CREATE INDEX `sessions_user_idx` ON `sessions` (`user_id`);--> statement-breakpoint
CREATE TABLE `users` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`email` text NOT NULL,
	`email_verified` integer DEFAULT false NOT NULL,
	`image` text,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `users_email_unique` ON `users` (`email`);--> statement-breakpoint
CREATE INDEX `users_email_idx` ON `users` (`email`);--> statement-breakpoint
CREATE TABLE `verifications` (
	`id` text PRIMARY KEY NOT NULL,
	`identifier` text NOT NULL,
	`value` text NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL
);
--> statement-breakpoint
CREATE INDEX `verifications_identifier_idx` ON `verifications` (`identifier`);--> statement-breakpoint
CREATE TABLE `candles` (
	`instrument_id` text NOT NULL,
	`interval` text NOT NULL,
	`ts` integer NOT NULL,
	`open` real NOT NULL,
	`high` real NOT NULL,
	`low` real NOT NULL,
	`close` real NOT NULL,
	`volume` real DEFAULT 0 NOT NULL,
	PRIMARY KEY(`instrument_id`, `interval`, `ts`),
	FOREIGN KEY (`instrument_id`) REFERENCES `instruments`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "candles_interval_check" CHECK("interval" in ('1h', '1d', '1w', '1M'))
) WITHOUT ROWID;
--> statement-breakpoint
CREATE INDEX `candles_interval_ts_idx` ON `candles` (`interval`,`ts`);--> statement-breakpoint
CREATE TABLE `daily_reviews` (
	`id` text PRIMARY KEY NOT NULL,
	`review_date` text NOT NULL,
	`market` text NOT NULL,
	`plan_json` text NOT NULL,
	`review_json` text NOT NULL,
	`author_id` text,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	FOREIGN KEY (`author_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `daily_reviews_date_author_uq` ON `daily_reviews` (`review_date`,`author_id`);--> statement-breakpoint
CREATE INDEX `daily_reviews_author_idx` ON `daily_reviews` (`author_id`);--> statement-breakpoint
CREATE TABLE `instruments` (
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
	CONSTRAINT "instruments_asset_class_check" CHECK("asset_class" in ('equity', 'etf', 'index', 'crypto', 'fx'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `instruments_symbol_unique` ON `instruments` (`symbol`);--> statement-breakpoint
CREATE INDEX `instruments_asset_class_idx` ON `instruments` (`asset_class`);--> statement-breakpoint
CREATE INDEX `instruments_market_idx` ON `instruments` (`market`);--> statement-breakpoint
CREATE INDEX `instruments_sector_idx` ON `instruments` (`sector`);--> statement-breakpoint
CREATE TABLE `research_experiments` (
	`id` text PRIMARY KEY NOT NULL,
	`hypothesis_id` text NOT NULL,
	`strategy_spec` text NOT NULL,
	`split_config` text NOT NULL,
	`cost_model` text NOT NULL,
	`status` text DEFAULT 'draft' NOT NULL,
	`trials` integer DEFAULT 0 NOT NULL,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	FOREIGN KEY (`hypothesis_id`) REFERENCES `research_hypotheses`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "research_experiments_status_check" CHECK("status" in ('draft', 'validated', 'rejected', 'paper', 'live'))
);
--> statement-breakpoint
CREATE INDEX `research_experiments_hypothesis_idx` ON `research_experiments` (`hypothesis_id`);--> statement-breakpoint
CREATE INDEX `research_experiments_status_idx` ON `research_experiments` (`status`);--> statement-breakpoint
CREATE INDEX `research_experiments_created_idx` ON `research_experiments` (`created_at`);--> statement-breakpoint
CREATE TABLE `research_gates` (
	`id` text PRIMARY KEY NOT NULL,
	`experiment_id` text NOT NULL,
	`gate` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`checks` text NOT NULL,
	`decided_by` text,
	`decided_at` integer,
	`note` text,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	FOREIGN KEY (`experiment_id`) REFERENCES `research_experiments`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "research_gates_gate_check" CHECK("gate" in ('code', 'paper', 'small_capital')),
	CONSTRAINT "research_gates_status_check" CHECK("status" in ('passed', 'failed', 'pending'))
);
--> statement-breakpoint
CREATE INDEX `research_gates_experiment_idx` ON `research_gates` (`experiment_id`);--> statement-breakpoint
CREATE INDEX `research_gates_gate_idx` ON `research_gates` (`gate`,`status`);--> statement-breakpoint
CREATE TABLE `research_hypotheses` (
	`id` text PRIMARY KEY NOT NULL,
	`title` text NOT NULL,
	`economic_claim` text NOT NULL,
	`dependent_variable` text NOT NULL,
	`predictors` text NOT NULL,
	`sample_from` text NOT NULL,
	`sample_to` text NOT NULL,
	`null_hypothesis` text NOT NULL,
	`economic_story` text NOT NULL,
	`status` text DEFAULT 'draft' NOT NULL,
	`author_id` text,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	FOREIGN KEY (`author_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "research_hypotheses_status_check" CHECK("status" in ('draft', 'approved', 'rejected', 'archived'))
);
--> statement-breakpoint
CREATE INDEX `research_hypotheses_status_idx` ON `research_hypotheses` (`status`);--> statement-breakpoint
CREATE INDEX `research_hypotheses_author_idx` ON `research_hypotheses` (`author_id`);--> statement-breakpoint
CREATE INDEX `research_hypotheses_created_idx` ON `research_hypotheses` (`created_at`);--> statement-breakpoint
CREATE TABLE `research_trials` (
	`id` text PRIMARY KEY NOT NULL,
	`experiment_id` text NOT NULL,
	`seq` integer NOT NULL,
	`params` text NOT NULL,
	`metrics` text NOT NULL,
	`outcome` text NOT NULL,
	`reason` text,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	FOREIGN KEY (`experiment_id`) REFERENCES `research_experiments`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "research_trials_outcome_check" CHECK("outcome" in ('accepted', 'rejected', 'aborted'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `research_trials_experiment_seq_idx` ON `research_trials` (`experiment_id`,`seq`);--> statement-breakpoint
CREATE TABLE `team_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`hypothesis_id` text,
	`user_id` text,
	`question` text NOT NULL,
	`status` text NOT NULL,
	`verdict` text NOT NULL,
	`stage` text NOT NULL,
	`result` text NOT NULL,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "team_runs_status_check" CHECK("status" in ('completed', 'halted', 'failed')),
	CONSTRAINT "team_runs_verdict_check" CHECK("verdict" in ('pass', 'reject', 'no_trade'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `team_runs_run_id_idx` ON `team_runs` (`run_id`);--> statement-breakpoint
CREATE INDEX `team_runs_created_idx` ON `team_runs` (`created_at`);--> statement-breakpoint
CREATE INDEX `team_runs_hypothesis_idx` ON `team_runs` (`hypothesis_id`);--> statement-breakpoint
CREATE INDEX `team_runs_user_idx` ON `team_runs` (`user_id`);--> statement-breakpoint
CREATE TABLE `watchlist_items` (
	`watchlist_id` text NOT NULL,
	`instrument_id` text NOT NULL,
	`position` integer DEFAULT 0 NOT NULL,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	PRIMARY KEY(`watchlist_id`, `instrument_id`),
	FOREIGN KEY (`watchlist_id`) REFERENCES `watchlists`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`instrument_id`) REFERENCES `instruments`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `watchlists` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text,
	`name` text NOT NULL,
	`market` text DEFAULT 'us' NOT NULL,
	`is_featured` integer DEFAULT false NOT NULL,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `watchlists_user_idx` ON `watchlists` (`user_id`);--> statement-breakpoint
CREATE INDEX `watchlists_market_idx` ON `watchlists` (`market`);