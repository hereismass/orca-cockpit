ALTER TABLE `items` ADD `fetch_seq` integer;--> statement-breakpoint
ALTER TABLE `sync_state` ADD `fetch_seq` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `sync_state` ADD `data_seq` integer;--> statement-breakpoint
ALTER TABLE `sync_state` ADD `superseded_count` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `sync_state` ADD `last_superseded_at` text;--> statement-breakpoint
ALTER TABLE `sync_state` ADD `stale_count` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `sync_state` ADD `last_stale_at` text;