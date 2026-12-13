CREATE TABLE `session_run_owner` (
	`session_id` text PRIMARY KEY,
	`run_id` text NOT NULL,
	`epoch` integer NOT NULL,
	`owner_id` text NOT NULL,
	`pid` integer NOT NULL,
	`kind` text NOT NULL,
	`started_at` integer NOT NULL,
	`released_at` integer
);
