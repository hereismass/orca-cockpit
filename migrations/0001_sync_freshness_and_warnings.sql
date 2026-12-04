ALTER TABLE `sync_state` ADD `data_as_of` text;--> statement-breakpoint
ALTER TABLE `sync_state` ADD `last_warnings` text DEFAULT '[]' NOT NULL;