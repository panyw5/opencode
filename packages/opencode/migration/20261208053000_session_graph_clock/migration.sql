CREATE TABLE `session_graph_clock` (
	`id` integer PRIMARY KEY,
	`revision` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
INSERT INTO session_graph_clock (id, revision) VALUES (1, 0);
--> statement-breakpoint
CREATE TRIGGER session_graph_insert AFTER INSERT ON session BEGIN
  UPDATE session_graph_clock SET revision = revision + 1 WHERE id = 1;
END;
--> statement-breakpoint
CREATE TRIGGER session_graph_delete AFTER DELETE ON session BEGIN
  UPDATE session_graph_clock SET revision = revision + 1 WHERE id = 1;
END;
--> statement-breakpoint
CREATE TRIGGER session_graph_update AFTER UPDATE ON session
WHEN OLD.title IS NOT NEW.title OR OLD.parent_id IS NOT NEW.parent_id
  OR OLD.project_id IS NOT NEW.project_id OR OLD.location_id IS NOT NEW.location_id
  OR OLD.directory IS NOT NEW.directory OR OLD.workspace_id IS NOT NEW.workspace_id
  OR OLD.time_archived IS NOT NEW.time_archived
  OR json_extract(OLD.metadata, '$.external') IS NOT json_extract(NEW.metadata, '$.external')
  OR json_extract(OLD.metadata, '$.channel') IS NOT json_extract(NEW.metadata, '$.channel')
BEGIN
  UPDATE session_graph_clock SET revision = revision + 1 WHERE id = 1;
END;
--> statement-breakpoint
CREATE TRIGGER session_graph_fork_insert AFTER INSERT ON session_fork BEGIN
  UPDATE session_graph_clock SET revision = revision + 1 WHERE id = 1;
END;
--> statement-breakpoint
CREATE TRIGGER session_graph_fork_update AFTER UPDATE ON session_fork BEGIN
  UPDATE session_graph_clock SET revision = revision + 1 WHERE id = 1;
END;
--> statement-breakpoint
CREATE TRIGGER session_graph_fork_delete AFTER DELETE ON session_fork BEGIN
  UPDATE session_graph_clock SET revision = revision + 1 WHERE id = 1;
END;
--> statement-breakpoint
CREATE TRIGGER session_graph_legacy_first AFTER INSERT ON message
WHEN NOT EXISTS (SELECT 1 FROM message WHERE session_id=NEW.session_id AND id<>NEW.id)
BEGIN UPDATE session_graph_clock SET revision=revision+1 WHERE id=1; END;
--> statement-breakpoint
CREATE TRIGGER session_graph_legacy_last AFTER DELETE ON message
WHEN NOT EXISTS (SELECT 1 FROM message WHERE session_id=OLD.session_id)
BEGIN UPDATE session_graph_clock SET revision=revision+1 WHERE id=1; END;
--> statement-breakpoint
CREATE TRIGGER session_graph_v2_first AFTER INSERT ON session_message
WHEN NOT EXISTS (SELECT 1 FROM message WHERE session_id=NEW.session_id)
  AND NOT EXISTS (SELECT 1 FROM session_message WHERE session_id=NEW.session_id AND id<>NEW.id)
BEGIN UPDATE session_graph_clock SET revision=revision+1 WHERE id=1; END;
--> statement-breakpoint
CREATE TRIGGER session_graph_v2_last AFTER DELETE ON session_message
WHEN NOT EXISTS (SELECT 1 FROM message WHERE session_id=OLD.session_id)
  AND NOT EXISTS (SELECT 1 FROM session_message WHERE session_id=OLD.session_id)
BEGIN UPDATE session_graph_clock SET revision=revision+1 WHERE id=1; END;
