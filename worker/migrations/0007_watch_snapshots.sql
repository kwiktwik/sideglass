CREATE TABLE `watch_snapshots` (
	`id` text PRIMARY KEY NOT NULL,
	`watch_id` text NOT NULL,
	`workspace_id` text NOT NULL,
	`at` integer NOT NULL,
	`sha256` text NOT NULL,
	`bytes` integer NOT NULL,
	`status` integer,
	`r2_key` text,
	`body_cipher` text
);
--> statement-breakpoint
CREATE INDEX `watch_snapshots_watch` ON `watch_snapshots` (`workspace_id`,`watch_id`,`at`);--> statement-breakpoint
ALTER TABLE `watch_runs` ADD `snapshot_id` text;--> statement-breakpoint
ALTER TABLE `watches` ADD `baseline_snapshot_id` text;