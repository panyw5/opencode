CREATE TABLE `sync_replica` (
	`owner_id` text PRIMARY KEY,
	`project_id` text NOT NULL,
	`workspace_id` text NOT NULL,
	`aggregates` text NOT NULL,
	`hashes` text NOT NULL,
	`boundaries` text NOT NULL
);
