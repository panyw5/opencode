import { sqliteTable, text, integer } from "drizzle-orm/sqlite-core"

export const EventSequenceTable = sqliteTable("event_sequence", {
  aggregate_id: text().notNull().primaryKey(),
  seq: integer().notNull(),
  owner_id: text(),
  verified_import: text({ mode: "json" }).$type<{
    projectID: string
    workspaceID: string
    seq: number
    id: string
  }>(),
})

export const EventTable = sqliteTable("event", {
  id: text().primaryKey(),
  aggregate_id: text()
    .notNull()
    .references(() => EventSequenceTable.aggregate_id, { onDelete: "cascade" }),
  seq: integer().notNull(),
  type: text().notNull(),
  data: text({ mode: "json" }).$type<Record<string, unknown>>().notNull(),
})

// Only a configured remote workspace pull may replace this authoritative set.
// Boundary records deliberately contain IDs, not the foreign endpoint's scope.
export const SyncReplicaTable = sqliteTable("sync_replica", {
  owner_id: text().primaryKey(),
  project_id: text().notNull(),
  workspace_id: text().notNull(),
  aggregates: text({ mode: "json" }).$type<string[]>().notNull(),
  excluded: text({ mode: "json" }).$type<string[]>().notNull().default([]),
  hashes: text({ mode: "json" }).$type<Record<string, string>>().notNull(),
  boundaries: text({ mode: "json" }).$type<{ id: string; source: string; target: string; type: "fork" }[]>().notNull(),
})
