CREATE TABLE `session_fork_snapshot` (
	`session_id` text PRIMARY KEY,
	`messages` text NOT NULL,
	`seed` text,
	CONSTRAINT `fk_session_fork_snapshot_session_id_session_id_fk` FOREIGN KEY (`session_id`) REFERENCES `session`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `session_fork` (
	`id` text PRIMARY KEY,
	`source_session_id` text NOT NULL,
	`target_session_id` text NOT NULL,
	`request_scope` text NOT NULL,
	`request_id` text NOT NULL,
	`source_location_id` text,
	`target_location_id` text,
	`status` text NOT NULL,
	`revision` integer NOT NULL,
	`time_created` integer NOT NULL,
	`data` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `session_fork_target_session_id_idx` ON `session_fork` (`target_session_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `session_fork_request_scope_request_id_idx` ON `session_fork` (`request_scope`,`request_id`);--> statement-breakpoint
CREATE INDEX `session_fork_source_session_id_time_created_id_idx` ON `session_fork` (`source_session_id`,`time_created`,`id`);--> statement-breakpoint
CREATE INDEX `session_fork_source_location_id_idx` ON `session_fork` (`source_location_id`);--> statement-breakpoint
CREATE INDEX `session_fork_target_location_id_idx` ON `session_fork` (`target_location_id`);--> statement-breakpoint
CREATE INDEX `session_fork_status_idx` ON `session_fork` (`status`);