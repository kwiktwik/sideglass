-- Managed geo exits (KWIK-1127, P4-27): a watch can name the country it calls from, and each run records the exit used.
ALTER TABLE `watches` ADD `country` text;--> statement-breakpoint
ALTER TABLE `watch_runs` ADD `exit` text;
