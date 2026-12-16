CREATE TABLE `session_run_request` (
	`id` text PRIMARY KEY,
	`session_id` text NOT NULL,
	`run_id` text NOT NULL,
	`epoch` integer NOT NULL,
	`owner_id` text NOT NULL,
	`directory` text NOT NULL,
	`kind` text NOT NULL,
	`request` text NOT NULL,
	`decision` text
);
--> statement-breakpoint
CREATE INDEX `session_run_request_run_idx` ON `session_run_request` (`run_id`);--> statement-breakpoint
CREATE INDEX `session_run_request_dir_idx` ON `session_run_request` (`directory`,`kind`);