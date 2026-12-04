-- A chat about a personal task, asked from the panel's Chat button and not yet taken by the bot's
-- new chat (`cockpit task-chat take`). Only the Todoist task's id: the bot reads the task itself
-- in Todoist. A take removes the row; one nobody took expires (`src/task-chats.ts`).
CREATE TABLE `task_chats` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`task_id` text NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `task_chats_created_idx` ON `task_chats` (`created_at`,`id`);--> statement-breakpoint
CREATE TRIGGER `task_chats_insert_version` AFTER INSERT ON `task_chats` BEGIN UPDATE `store_version` SET `n` = `n` + 1; END;--> statement-breakpoint
CREATE TRIGGER `task_chats_delete_version` AFTER DELETE ON `task_chats` BEGIN UPDATE `store_version` SET `n` = `n` + 1; END;
