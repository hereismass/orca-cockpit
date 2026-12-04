-- One number that every write to the store moves, whoever makes it: `cockpit watch` puts it on its
-- line, and `cockpit status` gives it, so the plugin's worker reads a change it already read once.
CREATE TABLE `store_version` (`n` integer NOT NULL);--> statement-breakpoint
INSERT INTO `store_version` (`n`) VALUES (0);--> statement-breakpoint
CREATE TRIGGER `items_insert_version` AFTER INSERT ON `items` BEGIN UPDATE `store_version` SET `n` = `n` + 1; END;--> statement-breakpoint
CREATE TRIGGER `items_update_version` AFTER UPDATE ON `items` BEGIN UPDATE `store_version` SET `n` = `n` + 1; END;--> statement-breakpoint
CREATE TRIGGER `items_delete_version` AFTER DELETE ON `items` BEGIN UPDATE `store_version` SET `n` = `n` + 1; END;--> statement-breakpoint
CREATE TRIGGER `changes_insert_version` AFTER INSERT ON `changes` BEGIN UPDATE `store_version` SET `n` = `n` + 1; END;--> statement-breakpoint
CREATE TRIGGER `changes_update_version` AFTER UPDATE ON `changes` BEGIN UPDATE `store_version` SET `n` = `n` + 1; END;--> statement-breakpoint
CREATE TRIGGER `changes_delete_version` AFTER DELETE ON `changes` BEGIN UPDATE `store_version` SET `n` = `n` + 1; END;--> statement-breakpoint
CREATE TRIGGER `notes_insert_version` AFTER INSERT ON `notes` BEGIN UPDATE `store_version` SET `n` = `n` + 1; END;--> statement-breakpoint
CREATE TRIGGER `notes_update_version` AFTER UPDATE ON `notes` BEGIN UPDATE `store_version` SET `n` = `n` + 1; END;--> statement-breakpoint
CREATE TRIGGER `notes_delete_version` AFTER DELETE ON `notes` BEGIN UPDATE `store_version` SET `n` = `n` + 1; END;--> statement-breakpoint
CREATE TRIGGER `sync_state_insert_version` AFTER INSERT ON `sync_state` BEGIN UPDATE `store_version` SET `n` = `n` + 1; END;--> statement-breakpoint
CREATE TRIGGER `sync_state_update_version` AFTER UPDATE ON `sync_state` BEGIN UPDATE `store_version` SET `n` = `n` + 1; END;--> statement-breakpoint
CREATE TRIGGER `sync_state_delete_version` AFTER DELETE ON `sync_state` BEGIN UPDATE `store_version` SET `n` = `n` + 1; END;--> statement-breakpoint
CREATE TRIGGER `messages_insert_version` AFTER INSERT ON `messages` BEGIN UPDATE `store_version` SET `n` = `n` + 1; END;--> statement-breakpoint
CREATE TRIGGER `messages_update_version` AFTER UPDATE ON `messages` BEGIN UPDATE `store_version` SET `n` = `n` + 1; END;--> statement-breakpoint
CREATE TRIGGER `messages_delete_version` AFTER DELETE ON `messages` BEGIN UPDATE `store_version` SET `n` = `n` + 1; END;
