import { sqliteTable, integer } from "drizzle-orm/sqlite-core"

// Triggers advance this clock in the same transaction as graph metadata changes.
export const SessionGraphClockTable = sqliteTable("session_graph_clock", {
  id: integer().primaryKey(),
  revision: integer().notNull().default(0),
})
