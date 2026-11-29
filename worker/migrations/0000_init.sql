CREATE TABLE `alert_channels` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`kind` text NOT NULL,
	`target` text NOT NULL,
	`created_at` integer NOT NULL,
	`last_error` text,
	`last_error_at` integer
);
--> statement-breakpoint
CREATE INDEX `alert_channels_workspace` ON `alert_channels` (`workspace_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `alert_rules` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`subject` text NOT NULL,
	`subject_id` text NOT NULL,
	`change_types` text NOT NULL,
	`quiet_start` integer,
	`quiet_end` integer,
	`max_per_hour` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `alert_rules_subject` ON `alert_rules` (`workspace_id`,`subject`,`subject_id`);--> statement-breakpoint
CREATE TABLE `alert_sends` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`channel_id` text NOT NULL,
	`watch_id` text,
	`subject_id` text,
	`at` integer NOT NULL,
	`text` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `alert_sends_workspace` ON `alert_sends` (`workspace_id`,`at`);--> statement-breakpoint
CREATE INDEX `alert_sends_channel` ON `alert_sends` (`workspace_id`,`channel_id`,`at`);--> statement-breakpoint
CREATE TABLE `analyses` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`package_name` text NOT NULL,
	`version` text NOT NULL,
	`at` integer NOT NULL,
	`file_names` text NOT NULL,
	`hosts` text NOT NULL,
	`paths` text NOT NULL,
	`permissions` text NOT NULL,
	`exported` text NOT NULL,
	`package_hits` text NOT NULL,
	`flags` text NOT NULL,
	`strings` text NOT NULL,
	`secrets` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `analyses_package` ON `analyses` (`workspace_id`,`package_name`,`at`);--> statement-breakpoint
CREATE TABLE `api_tokens` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`user_id` text NOT NULL,
	`name` text NOT NULL,
	`prefix` text NOT NULL,
	`hash` text NOT NULL,
	`created_at` integer NOT NULL,
	`revoked_at` integer,
	`last_used_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `api_tokens_hash_unique` ON `api_tokens` (`hash`);--> statement-breakpoint
CREATE INDEX `api_tokens_workspace` ON `api_tokens` (`workspace_id`);--> statement-breakpoint
CREATE TABLE `billing_notices` (
	`event_id` text PRIMARY KEY NOT NULL,
	`occurred_at` integer NOT NULL,
	`workspace_id` text NOT NULL,
	`customer_id` text,
	`subscription_id` text,
	`type` text NOT NULL,
	`plan` text,
	`period_end` integer
);
--> statement-breakpoint
CREATE INDEX `billing_notices_workspace` ON `billing_notices` (`workspace_id`);--> statement-breakpoint
CREATE TABLE `block_hosts` (
	`host` text PRIMARY KEY NOT NULL,
	`note` text NOT NULL,
	`at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `block_requests` (
	`id` text PRIMARY KEY NOT NULL,
	`host` text NOT NULL,
	`email` text NOT NULL,
	`note` text NOT NULL,
	`at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `block_requests_email` ON `block_requests` (`email`);--> statement-breakpoint
CREATE TABLE `capacity_choices` (
	`workspace_id` text PRIMARY KEY NOT NULL,
	`watch_ids` text NOT NULL,
	`app_ids` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `change_events` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`subject` text NOT NULL,
	`subject_id` text NOT NULL,
	`at` integer NOT NULL,
	`type` text NOT NULL,
	`summary` text NOT NULL,
	`before` text,
	`after` text
);
--> statement-breakpoint
CREATE INDEX `change_events_workspace` ON `change_events` (`workspace_id`,`at`);--> statement-breakpoint
CREATE INDEX `change_events_subject` ON `change_events` (`workspace_id`,`subject`,`subject_id`);--> statement-breakpoint
CREATE TABLE `device_grants` (
	`id` text PRIMARY KEY NOT NULL,
	`user_code` text NOT NULL,
	`device_hash` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`interval_seconds` integer NOT NULL,
	`status` text NOT NULL,
	`user_id` text,
	`workspace_id` text,
	`session_token` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `device_grants_device_hash_unique` ON `device_grants` (`device_hash`);--> statement-breakpoint
CREATE INDEX `device_grants_code` ON `device_grants` (`user_code`);--> statement-breakpoint
CREATE TABLE `digest_marks` (
	`workspace_id` text NOT NULL,
	`week` text NOT NULL,
	PRIMARY KEY(`workspace_id`, `week`)
);
--> statement-breakpoint
CREATE TABLE `held_alerts` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`channel_id` text NOT NULL,
	`watch_id` text,
	`at` integer NOT NULL,
	`not_before` integer NOT NULL,
	`text` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `held_alerts_ready` ON `held_alerts` (`not_before`);--> statement-breakpoint
CREATE TABLE `host_backoffs` (
	`host` text PRIMARY KEY NOT NULL,
	`until` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `host_hits` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`host` text NOT NULL,
	`at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `host_hits_host` ON `host_hits` (`host`,`at`);--> statement-breakpoint
CREATE INDEX `host_hits_at` ON `host_hits` (`at`);--> statement-breakpoint
CREATE TABLE `magic_links` (
	`id` text PRIMARY KEY NOT NULL,
	`email` text NOT NULL,
	`token_hash` text NOT NULL,
	`legal` text,
	`next` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`used_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `magic_links_token_hash_unique` ON `magic_links` (`token_hash`);--> statement-breakpoint
CREATE TABLE `oauth_states` (
	`id` text PRIMARY KEY NOT NULL,
	`provider` text NOT NULL,
	`state` text NOT NULL,
	`legal` text,
	`next` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `oauth_states_state` ON `oauth_states` (`provider`,`state`);--> statement-breakpoint
CREATE TABLE `sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`workspace_id` text NOT NULL,
	`token_hash` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`revoked_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sessions_token_hash_unique` ON `sessions` (`token_hash`);--> statement-breakpoint
CREATE INDEX `sessions_user` ON `sessions` (`user_id`);--> statement-breakpoint
CREATE TABLE `settings` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `share_links` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`title` text NOT NULL,
	`created_at` integer NOT NULL,
	`calls` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `share_links_workspace` ON `share_links` (`workspace_id`);--> statement-breakpoint
CREATE TABLE `snapshots` (
	`id` text PRIMARY KEY NOT NULL,
	`app_id` text NOT NULL,
	`workspace_id` text NOT NULL,
	`fetched_at` integer NOT NULL,
	`listing` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `snapshots_app` ON `snapshots` (`workspace_id`,`app_id`,`fetched_at`);--> statement-breakpoint
CREATE TABLE `tracked_apps` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`package_name` text NOT NULL,
	`play_url` text NOT NULL,
	`created_at` integer NOT NULL,
	`paused` integer NOT NULL,
	`pause_reason` text,
	`last_fetched_at` integer,
	`last_error` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `tracked_apps_package` ON `tracked_apps` (`workspace_id`,`package_name`);--> statement-breakpoint
CREATE TABLE `users` (
	`id` text PRIMARY KEY NOT NULL,
	`email` text NOT NULL,
	`name` text,
	`created_at` integer NOT NULL,
	`legal` text NOT NULL,
	`legal_history` text,
	`deletion_requested_at` integer,
	`deletion_due_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `users_email_unique` ON `users` (`email`);--> statement-breakpoint
CREATE INDEX `users_deletion_due` ON `users` (`deletion_due_at`);--> statement-breakpoint
CREATE TABLE `watch_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`watch_id` text NOT NULL,
	`workspace_id` text NOT NULL,
	`at` integer NOT NULL,
	`status` integer,
	`bytes` integer NOT NULL,
	`error` text,
	`diff` text
);
--> statement-breakpoint
CREATE INDEX `watch_runs_watch` ON `watch_runs` (`workspace_id`,`watch_id`,`at`);--> statement-breakpoint
CREATE INDEX `watch_runs_at` ON `watch_runs` (`workspace_id`,`at`);--> statement-breakpoint
CREATE TABLE `watches` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`name` text NOT NULL,
	`method` text NOT NULL,
	`url` text NOT NULL,
	`host` text NOT NULL,
	`headers` text NOT NULL,
	`body_cipher` text,
	`every_seconds` integer NOT NULL,
	`ignore_keys` text NOT NULL,
	`created_at` integer NOT NULL,
	`paused` integer NOT NULL,
	`pause_reason` text,
	`pause_detail` text,
	`auth_fails` integer NOT NULL,
	`next_run_at` integer NOT NULL,
	`streak_paths` text,
	`streak` integer NOT NULL,
	`suggest_ignore_keys` text,
	`suggestion_sent` integer NOT NULL,
	`last_body_cipher` text
);
--> statement-breakpoint
CREATE INDEX `watches_workspace` ON `watches` (`workspace_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `watches_due` ON `watches` (`paused`,`next_run_at`);--> statement-breakpoint
CREATE TABLE `workspaces` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`owner_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`applied_plan` text NOT NULL,
	`customer_id` text,
	`customer_event_at` integer NOT NULL,
	`subscription_id` text,
	`wrapped_key` text NOT NULL,
	`suspended_at` integer,
	`suspend_reason` text,
	`phones_stopped_at` integer
);
--> statement-breakpoint
CREATE INDEX `workspaces_owner` ON `workspaces` (`owner_id`);--> statement-breakpoint
CREATE INDEX `workspaces_customer` ON `workspaces` (`customer_id`);--> statement-breakpoint
CREATE INDEX `workspaces_subscription` ON `workspaces` (`subscription_id`);