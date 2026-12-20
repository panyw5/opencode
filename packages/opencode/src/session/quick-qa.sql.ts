import { sqliteTable, text, integer, index } from "drizzle-orm/sqlite-core"
import { SessionTable } from "./session.sql"
import type { SessionID } from "./schema"

export type QuickQATurnRow = {
  id: string
  role: "user" | "assistant"
  text: string
  createdAt: number
}

export type QuickQAChannelRow = {
  kind?: "acp" | "cli"
  advisor: string
  model?: string
  mode?: string
}

export const SessionQuickQATable = sqliteTable(
  "session_quick_qa",
  {
    id: text().primaryKey(),
    session_id: text()
      .$type<SessionID>()
      .notNull()
      .references(() => SessionTable.id, { onDelete: "cascade" }),
    directory: text().notNull().default(""),
    turn_id: text().notNull(),
    role: text().$type<"user" | "assistant">().notNull(),
    message_id: text(),
    selected_markdown: text().notNull().default(""),
    selected_text: text().notNull().default(""),
    prefix: text().notNull().default(""),
    suffix: text().notNull().default(""),
    qa_session_id: text(),
    qa_directory: text(),
    qa_channel: text({ mode: "json" }).$type<QuickQAChannelRow>(),
    turns: text({ mode: "json" }).$type<QuickQATurnRow[]>().notNull().default([]),
    time_created: integer().notNull(),
    time_updated: integer().notNull(),
  },
  (table) => [
    index("session_quick_qa_session_idx").on(table.session_id),
    index("session_quick_qa_updated_idx").on(table.time_updated),
  ],
)
