CREATE TABLE `admin_actions` (
	`id` text PRIMARY KEY NOT NULL,
	`at` integer NOT NULL,
	`actor` text NOT NULL,
	`action` text NOT NULL,
	`workspace_id` text,
	`detail` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `admin_actions_workspace` ON `admin_actions` (`workspace_id`,`at`);--> statement-breakpoint
CREATE INDEX `admin_actions_at` ON `admin_actions` (`at`);