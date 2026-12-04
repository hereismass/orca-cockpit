ALTER TABLE `sync_state` ADD `first_succeeded_at` text;--> statement-breakpoint
-- Stores synced before this column: the first applied sync is the time of the collector's first logged change.
UPDATE `sync_state` SET `first_succeeded_at` = (SELECT min(`at`) FROM `changes` WHERE `changes`.`source` = `sync_state`.`collector`) WHERE `last_succeeded_at` IS NOT NULL;
