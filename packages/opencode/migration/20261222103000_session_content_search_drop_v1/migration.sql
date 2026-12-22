-- Remove the legacy v1 FTS table now that session content search uses the v2 dual-index schema.
DROP TABLE IF EXISTS `session_content_fts`;
