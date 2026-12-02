CREATE TABLE `phone_sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`host` text NOT NULL,
	`slot` integer NOT NULL,
	`opened_at` integer NOT NULL,
	`last_beat_at` integer NOT NULL,
	`ended_at` integer,
	`end_reason` text,
	`lease_until` integer NOT NULL,
	`released_at` integer
);
--> statement-breakpoint
CREATE INDEX `phone_sessions_workspace` ON `phone_sessions` (`workspace_id`,`opened_at`);--> statement-breakpoint
CREATE INDEX `phone_sessions_open` ON `phone_sessions` (`ended_at`);