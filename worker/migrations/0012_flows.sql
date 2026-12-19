CREATE TABLE `flow_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`flow_id` text NOT NULL,
	`status` text NOT NULL,
	`queued_at` integer NOT NULL,
	`started_at` integer,
	`ended_at` integer,
	`minutes` integer NOT NULL,
	`snapshot_id` text,
	`failed_step` integer,
	`error` text,
	`fail_shot` text,
	`scheduled` integer NOT NULL,
	`session_id` text
);
--> statement-breakpoint
CREATE INDEX `flow_runs_flow` ON `flow_runs` (`workspace_id`,`flow_id`,`queued_at`);--> statement-breakpoint
CREATE INDEX `flow_runs_month` ON `flow_runs` (`workspace_id`,`queued_at`);--> statement-breakpoint
CREATE INDEX `flow_runs_status` ON `flow_runs` (`status`,`queued_at`);--> statement-breakpoint
CREATE TABLE `flows` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`name` text NOT NULL,
	`package_name` text NOT NULL,
	`flow` text NOT NULL,
	`secrets_cipher` text,
	`every_minutes` integer,
	`next_run_at` integer,
	`paused` integer NOT NULL,
	`last_run_minutes` integer,
	`rights_confirmed_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `flows_workspace` ON `flows` (`workspace_id`,`name`);--> statement-breakpoint
CREATE INDEX `flows_due` ON `flows` (`next_run_at`);