-- Sign-in moves to thecurio-auth (KWIK-1060): accounts are keyed on auth's user id, and the worker's own
-- magic-link tokens and OAuth states go. There is no production data in either table.
DROP TABLE `magic_links`;--> statement-breakpoint
DROP TABLE `oauth_states`;--> statement-breakpoint
ALTER TABLE `users` ADD `auth_user_id` text;--> statement-breakpoint
CREATE UNIQUE INDEX `users_auth_user_id_unique` ON `users` (`auth_user_id`);