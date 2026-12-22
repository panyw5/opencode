-- Dual contentless FTS5 indexes for fast substring and CJK (2-char + 3+ char) search.
CREATE TABLE IF NOT EXISTS `session_content_search_doc` (
	`row_id` integer PRIMARY KEY AUTOINCREMENT,
	`part_id` text NOT NULL UNIQUE,
	`message_id` text NOT NULL,
	`session_id` text NOT NULL,
	`has_cjk` integer NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `session_content_search_doc_session_idx` ON `session_content_search_doc` (`session_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `session_content_search_doc_message_idx` ON `session_content_search_doc` (`message_id`);
--> statement-breakpoint
CREATE VIRTUAL TABLE IF NOT EXISTS `session_content_fts_trigram` USING fts5(
	`text`,
	content = '',
	contentless_delete = 1,
	tokenize = 'trigram'
);
--> statement-breakpoint
CREATE VIRTUAL TABLE IF NOT EXISTS `session_content_fts_cjk` USING fts5(
	`text`,
	content = '',
	contentless_delete = 1,
	tokenize = 'unicode61'
);
--> statement-breakpoint
-- If a user already enabled the legacy unicode61 index, schedule an automatic backfill into v2.
DELETE FROM `session_content_fts`;
--> statement-breakpoint
UPDATE `session_content_search_progress`
SET
	`state` = 'running',
	`indexed` = 0,
	`total` = 0,
	`cursor` = NULL,
	`complete` = 0,
	`generation` = `generation` + 1
WHERE `id` = 1 AND `enabled` = 1;
