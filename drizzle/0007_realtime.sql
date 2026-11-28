CREATE TABLE `staged_attachments` (
	`key` text PRIMARY KEY NOT NULL,
	`uid` text NOT NULL,
	`channel` text NOT NULL,
	`filename` text NOT NULL,
	`expires` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `staged_attachment_expiry` ON `staged_attachments` (`expires`);--> statement-breakpoint
ALTER TABLE `events` ADD `kind` text DEFAULT 'message.updated' NOT NULL;--> statement-breakpoint
ALTER TABLE `messages` ADD `client_message_id` text;--> statement-breakpoint
CREATE UNIQUE INDEX `message_client_id` ON `messages` (`uid`,`client_message_id`);