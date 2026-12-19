CREATE TABLE `agent_run_events` (
	`run_id` text NOT NULL,
	`seq` integer NOT NULL,
	`workspace_id` text NOT NULL,
	`at` integer NOT NULL,
	`tool` text NOT NULL,
	`args` text NOT NULL,
	`ok` integer NOT NULL,
	`summary` text NOT NULL,
	`shot_id` text,
	PRIMARY KEY(`run_id`, `seq`)
);
--> statement-breakpoint
CREATE TABLE `agent_run_files` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`workspace_id` text NOT NULL,
	`kind` text NOT NULL,
	`name` text NOT NULL,
	`content_type` text NOT NULL,
	`bytes` integer NOT NULL,
	`at` integer NOT NULL,
	`r2_key` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `agent_run_files_run` ON `agent_run_files` (`run_id`);--> statement-breakpoint
CREATE TABLE `agent_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`session_id` text NOT NULL,
	`started_at` integer NOT NULL,
	`share_id` text
);
--> statement-breakpoint
CREATE INDEX `agent_runs_workspace` ON `agent_runs` (`workspace_id`,`started_at`);--> statement-breakpoint
CREATE INDEX `agent_runs_session` ON `agent_runs` (`session_id`);--> statement-breakpoint
CREATE INDEX `agent_runs_share` ON `agent_runs` (`share_id`);