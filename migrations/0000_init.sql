CREATE TABLE `changes` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`item_id` text NOT NULL,
	`source` text NOT NULL,
	`kind` text NOT NULL,
	`change` text NOT NULL,
	`at` text NOT NULL,
	`fields` text DEFAULT '[]' NOT NULL,
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `changes_at_idx` ON `changes` (`at`);--> statement-breakpoint
CREATE INDEX `changes_item_idx` ON `changes` (`item_id`,`at`);--> statement-breakpoint
CREATE TABLE `items` (
	`id` text PRIMARY KEY NOT NULL,
	`source` text NOT NULL,
	`kind` text NOT NULL,
	`title` text NOT NULL,
	`url` text,
	`state` text,
	`source_created_at` text,
	`source_updated_at` text,
	`first_seen_at` text NOT NULL,
	`fetched_at` text NOT NULL,
	`changed_at` text NOT NULL,
	`gone_at` text,
	`data` text DEFAULT '{}' NOT NULL
);
--> statement-breakpoint
CREATE INDEX `items_kind_gone_idx` ON `items` (`kind`,`gone_at`);--> statement-breakpoint
CREATE INDEX `items_source_idx` ON `items` (`source`);--> statement-breakpoint
CREATE TABLE `notes` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`item_id` text,
	`author` text NOT NULL,
	`kind` text NOT NULL,
	`body` text DEFAULT '' NOT NULL,
	`data` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `notes_item_idx` ON `notes` (`item_id`);--> statement-breakpoint
CREATE INDEX `notes_created_idx` ON `notes` (`created_at`);--> statement-breakpoint
CREATE TABLE `sync_state` (
	`collector` text PRIMARY KEY NOT NULL,
	`last_started_at` text,
	`last_finished_at` text,
	`last_succeeded_at` text,
	`last_outcome` text,
	`last_error` text,
	`last_error_at` text,
	`cursor` text
);
