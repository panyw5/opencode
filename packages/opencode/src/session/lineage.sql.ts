import { sqliteTable, text, integer, index, uniqueIndex } from "drizzle-orm/sqlite-core"
import { sql } from "drizzle-orm"
import type { Info, ForkID } from "./fork-schema"
import type { SessionID } from "./schema"
import { SessionTable } from "./session.sql"
import type { MessageV2 } from "./message-v2"
import type { CodeModeInstructionTable } from "./code-mode-state.sql"
import type { InstructionSnapshotTable } from "./instruction-state.sql"

export type FrozenHistory = {
  history: MessageV2.WithParts[]
  code: (typeof CodeModeInstructionTable.$inferSelect)[]
  instructions: (typeof InstructionSnapshotTable.$inferSelect)[]
}

// Deliberately no endpoint FKs: removing a session never removes its lineage.
export const SessionForkTable = sqliteTable(
  "session_fork",
  {
    id: text().$type<ForkID>().primaryKey(),
    source_session_id: text().$type<SessionID>().notNull(),
    target_session_id: text().$type<SessionID>().notNull(),
    request_scope: text().notNull(),
    request_id: text().notNull(),
    source_location_id: text(),
    target_location_id: text(),
    status: text().$type<Info["status"]>().notNull(),
    revision: integer().notNull(),
    time_created: integer().notNull(),
    data: text({ mode: "json" }).$type<Info>().notNull(),
  },
  (t) => [
    uniqueIndex("session_fork_target_session_id_idx").on(t.target_session_id),
    uniqueIndex("session_fork_request_scope_request_id_idx").on(t.request_scope, t.request_id),
    index("session_fork_source_session_id_time_created_id_idx").on(t.source_session_id, t.time_created, t.id),
    index("session_fork_source_location_id_idx").on(t.source_location_id),
    index("session_fork_target_location_id_idx").on(t.target_location_id),
    index("session_fork_status_idx").on(t.status),
    index("session_fork_source_scope_idx").on(
      sql`json_extract(${t.data}, '$.source.projectID')`,
      sql`json_extract(${t.data}, '$.source.workspaceID')`,
    ),
    index("session_fork_target_scope_idx").on(
      sql`json_extract(${t.data}, '$.target.projectID')`,
      sql`json_extract(${t.data}, '$.target.workspaceID')`,
    ),
    uniqueIndex("session_fork_remote_identity_idx").on(
      sql`json_extract(${t.data}, '$.targetBackend.advisor')`,
      sql`json_extract(${t.data}, '$.remoteSessionID')`,
    ),
  ],
)

// Private execution material, not part of graph DTOs or durable lineage events.
export const SessionForkSnapshotTable = sqliteTable("session_fork_snapshot", {
  session_id: text()
    .$type<SessionID>()
    .primaryKey()
    .references(() => SessionTable.id, { onDelete: "cascade" }),
  messages: text({ mode: "json" }).$type<FrozenHistory>().notNull(),
  seed: text(),
})
