CREATE TABLE `session_run_submission` (
	`seq` integer PRIMARY KEY AUTOINCREMENT,
	`message_id` text NOT NULL UNIQUE,
	`session_id` text NOT NULL,
	`directory` text NOT NULL,
	`owner_id` text NOT NULL,
	`pid` integer NOT NULL,
	`input` text NOT NULL,
	CONSTRAINT `fk_session_run_submission_session_id_session_id_fk` FOREIGN KEY (`session_id`) REFERENCES `session`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX `session_run_submission_directory_idx` ON `session_run_submission` (`directory`,`seq`);