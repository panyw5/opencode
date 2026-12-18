import { sqliteTable, integer } from "drizzle-orm/sqlite-core"

// Legacy diagnostic clock. Graph cursors use a scoped metadata fingerprint;
// this global counter cannot expire another project's authorized snapshot.
export const SessionGraphClockTable = sqliteTable("session_graph_clock", {
  id: integer().primaryKey(),
  revision: integer().notNull().default(0),
})
