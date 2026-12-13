CREATE TABLE `background_shell` (
	`id` text PRIMARY KEY,
	`location` text NOT NULL,
	`session_id` text NOT NULL,
	`owner_id` text NOT NULL,
	`pid` integer NOT NULL,
	`info` text,
	`request` text,
	`deadline` integer
);
--> statement-breakpoint
CREATE INDEX `background_shell_location` ON `background_shell` (`location`,`session_id`);--> statement-breakpoint
CREATE INDEX `background_shell_owner` ON `background_shell` (`owner_id`,`location`,`request`);