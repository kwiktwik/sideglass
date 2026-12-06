ALTER TABLE `alert_rules` ADD `min_severity` text;--> statement-breakpoint
ALTER TABLE `alert_rules` ADD `channel_ids` text;--> statement-breakpoint
ALTER TABLE `alert_rules` ADD `high_channel_ids` text;--> statement-breakpoint
ALTER TABLE `alert_sends` ADD `change_id` text;--> statement-breakpoint
ALTER TABLE `change_events` ADD `severity` text;--> statement-breakpoint
ALTER TABLE `held_alerts` ADD `subject_id` text;--> statement-breakpoint
ALTER TABLE `held_alerts` ADD `change_id` text;--> statement-breakpoint
ALTER TABLE `watches` ADD `fail_streak` integer DEFAULT 0 NOT NULL;