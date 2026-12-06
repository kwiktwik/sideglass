CREATE TABLE `ui_shots` (
	`workspace_id` text NOT NULL,
	`sha256` text NOT NULL,
	`bytes` integer NOT NULL,
	`content_type` text NOT NULL,
	`at` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `sha256`)
);
--> statement-breakpoint
CREATE TABLE `ui_snapshots` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`package_name` text NOT NULL,
	`app_id` text,
	`version_name` text NOT NULL,
	`version_code` integer,
	`flow_name` text NOT NULL,
	`flow_sha256` text NOT NULL,
	`captured_at` integer NOT NULL,
	`received_at` integer NOT NULL,
	`screen_count` integer NOT NULL,
	`complete` integer NOT NULL,
	`r2_key` text NOT NULL,
	`shots` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `ui_snapshots_flow` ON `ui_snapshots` (`workspace_id`,`package_name`,`flow_name`,`captured_at`);