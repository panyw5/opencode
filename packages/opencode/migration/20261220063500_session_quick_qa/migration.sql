CREATE TABLE IF NOT EXISTS `session_quick_qa` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`directory` text DEFAULT '' NOT NULL,
	`turn_id` text NOT NULL,
	`role` text NOT NULL,
	`message_id` text,
	`selected_markdown` text DEFAULT '' NOT NULL,
	`selected_text` text DEFAULT '' NOT NULL,
	`prefix` text DEFAULT '' NOT NULL,
	`suffix` text DEFAULT '' NOT NULL,
	`qa_session_id` text,
	`qa_directory` text,
	`qa_channel` text,
	`turns` text DEFAULT '[]' NOT NULL,
	`time_created` integer NOT NULL,
	`time_updated` integer NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `session`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `session_quick_qa_session_idx` ON `session_quick_qa` (`session_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `session_quick_qa_updated_idx` ON `session_quick_qa` (`time_updated`);
