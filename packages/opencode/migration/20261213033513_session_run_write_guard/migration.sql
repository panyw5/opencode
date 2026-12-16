-- Only visible inside the writer's savepoint. Other connections never see a
-- committed permit, even if the process crashes in the middle of projection.
CREATE TABLE session_run_write_guard (run_id TEXT PRIMARY KEY NOT NULL);
--> statement-breakpoint
CREATE TRIGGER session_run_guard_message BEFORE UPDATE OF data ON message
WHEN EXISTS (
  SELECT 1 FROM session_run_owner r WHERE r.session_id = OLD.session_id
  AND r.released_at IS NULL AND r.kind = 'acp'
  AND NOT EXISTS (SELECT 1 FROM session_run_write_guard g WHERE g.run_id = r.run_id)
) AND json_extract(OLD.data, '$.role') = 'assistant'
  AND json_extract(OLD.data, '$.time.completed') IS NULL
  AND json_extract(NEW.data, '$.time.completed') IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'Active ACP reply belongs to another runtime');
END;
--> statement-breakpoint
CREATE TRIGGER session_run_guard_part BEFORE UPDATE OF data ON part
WHEN EXISTS (
  SELECT 1 FROM session_run_owner r WHERE r.session_id = OLD.session_id
  AND r.released_at IS NULL AND r.kind = 'acp'
  AND NOT EXISTS (SELECT 1 FROM session_run_write_guard g WHERE g.run_id = r.run_id)
) AND EXISTS (
  SELECT 1 FROM message m WHERE m.id = OLD.message_id
  AND json_extract(m.data, '$.role') = 'assistant'
  AND json_extract(m.data, '$.time.completed') IS NULL
)
BEGIN
  SELECT RAISE(ABORT, 'Active ACP part belongs to another runtime');
END;
