CREATE TABLE `agent_workspaces` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text,
	`name` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `agent_sessions` ADD `workspace_id` text REFERENCES agent_workspaces(id) ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE `agent_sessions` ADD `effort` text DEFAULT 'auto' NOT NULL;