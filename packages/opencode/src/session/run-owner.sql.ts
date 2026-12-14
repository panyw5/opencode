import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import type { MessageID, SessionID } from "./schema"
import { SessionTable } from "./session.sql"
import type { PromptInput } from "./prompt"
import type { Info as SessionStatus } from "./status"

// HTTP prompt envelopes retain all user input types, unlike the background
// notification inbox. The message ID is also the idempotency key.
export const RunSubmissionTable = sqliteTable(
  "session_run_submission",
  {
    seq: integer().primaryKey({ autoIncrement: true }),
    message_id: text().$type<MessageID>().notNull().unique(),
    session_id: text()
      .$type<SessionID>()
      .notNull()
      .references(() => SessionTable.id, { onDelete: "cascade" }),
    directory: text().notNull(),
    owner_id: text().notNull(),
    pid: integer().notNull(),
    input: text({ mode: "json" })
      .$type<{
        prompt: PromptInput
        previousUser?: MessageID
        held?: "superseded" | "not-materialized"
      }>()
      .notNull(),
  },
  (t) => [index("session_run_submission_directory_idx").on(t.directory, t.seq)],
)

// Retain the generation across releases. Admission also covers transient
// sessions before the first message is persisted.
export const RunOwnerTable = sqliteTable("session_run_owner", {
  session_id: text().$type<SessionID>().primaryKey(),
  run_id: text().notNull(),
  epoch: integer().notNull(),
  owner_id: text().notNull(),
  pid: integer().notNull(),
  kind: text().notNull(),
  started_at: integer().notNull(),
  released_at: integer(),
  status_snapshot: text({ mode: "json" }).$type<{ runID: string; status: Exclude<SessionStatus, { type: "idle" }> }>(),
})

// A request belongs to one generation. Only the executing process settles
// the local Deferred; another process can submit one decision for that request.
export const RunRequestTable = sqliteTable(
  "session_run_request",
  {
    id: text().primaryKey(),
    session_id: text().$type<SessionID>().notNull(),
    run_id: text().notNull(),
    epoch: integer().notNull(),
    owner_id: text().notNull(),
    directory: text().notNull(),
    kind: text().notNull(),
    request: text({ mode: "json" }).$type<unknown>().notNull(),
    decision: text({ mode: "json" }).$type<unknown>(),
  },
  (t) => [
    index("session_run_request_run_idx").on(t.run_id),
    index("session_run_request_dir_idx").on(t.directory, t.kind),
  ],
)
