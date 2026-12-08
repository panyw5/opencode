import { Schema } from "effect"
import { and, asc, eq, inArray, sql } from "drizzle-orm"
import { Database } from "@/storage/db"
import { SessionTable } from "@/session/session.sql"
import { SessionForkTable } from "@/session/lineage.sql"
import { forkScope, sessionScope, type Scope } from "@/session/graph-scope"
import type { Info as ForkInfo } from "@/session/fork-schema"
import { SyncEvent } from "."
import { EventSequenceTable, EventTable } from "./event.sql"

// Raw fork events include both endpoints. Never export a partially authorized
// fork aggregate; the graph API separately provides redacted boundary nodes.
export function aggregates(scope: Scope): string[] {
  return Database.use((db) => {
    const sessions = db
      .select({ id: SessionTable.id })
      .from(SessionTable)
      .where(sessionScope(scope))
      .all()
      .map((row) => row.id)
    const forks = db.select({ id: SessionForkTable.id }).from(SessionForkTable).where(forkScope(scope)).all()
    return [...sessions, ...forks.map((row) => row.id)]
  })
}

export function watermarks(scope: Scope): Record<string, number> {
  const ids = aggregates(scope)
  if (!ids.length) return {}
  return Database.use((db) =>
    Object.fromEntries(
      db
        .select()
        .from(EventSequenceTable)
        .where(inArray(EventSequenceTable.aggregate_id, ids))
        .all()
        .map((row) => [row.aggregate_id, row.seq]),
    ),
  )
}

export function history(scope: Scope, known: Record<string, number>) {
  const ids = aggregates(scope)
  if (!ids.length) return []
  // A bounded SQL key lookup avoids binding every watermark in one enormous
  // predicate. Unknown/untrusted keys do not expand the authorized aggregate set.
  return Database.use((db) =>
    db
      .select()
      .from(EventTable)
      .where(inArray(EventTable.aggregate_id, ids))
      .orderBy(asc(EventTable.aggregate_id), asc(EventTable.seq))
      .all()
      .filter((row) => row.seq > (known[row.aggregate_id] ?? -1)),
  )
}

function endpointAllowed(
  scope: Scope,
  endpoint: { projectID?: string; workspaceID?: string; directory?: string; locationID?: string },
) {
  return (
    endpoint.projectID === scope.projectID &&
    endpoint.workspaceID === scope.workspaceID &&
    (!scope.directory || endpoint.directory?.replaceAll("\\", "/") === scope.directory.replaceAll("\\", "/")) &&
    (!scope.locationID || endpoint.locationID === scope.locationID)
  )
}

export function authorizeReplay(
  scope: Scope,
  events: SyncEvent.SerializedEvent[],
  options?: { workspaceImport?: boolean },
) {
  const sessions = new Set(aggregates(scope))
  const imported =
    scope.workspaceID && options?.workspaceImport
      ? Database.use((db) =>
          db
            .select({ id: SessionTable.id })
            .from(SessionTable)
            .innerJoin(EventSequenceTable, eq(EventSequenceTable.aggregate_id, SessionTable.id))
            .where(
              and(eq(SessionTable.project_id, scope.projectID), eq(EventSequenceTable.owner_id, scope.workspaceID!)),
            )
            .all(),
        )
      : []
  for (const row of imported) sessions.add(row.id)
  const pendingForks = new Map<string, ForkInfo>()
  for (const event of events) {
    const definition = SyncEvent.registry.get(event.type)
    if (!definition || (definition.aggregate !== "sessionID" && definition.aggregate !== "forkID"))
      throw new Error("Unsupported sync aggregate")
    const data = Schema.decodeUnknownSync(definition.schema as Schema.Decoder<unknown, never>)(event.data) as Record<
      string,
      any
    >
    if (data[definition.aggregate] !== event.aggregateID) throw new Error("Sync aggregate identity mismatch")
    if (definition.aggregate === "forkID") {
      if (options?.workspaceImport) throw new Error("Cross-server lineage import is not supported")
      const stored =
        pendingForks.get(event.aggregateID) ??
        Database.use(
          (db) =>
            db
              .select()
              .from(SessionForkTable)
              .where(eq(SessionForkTable.id, event.aggregateID as ForkInfo["id"]))
              .get()?.data,
        )
      const info = (data.info ?? stored) as ForkInfo | undefined
      if (!info || !endpointAllowed(scope, info.source) || !endpointAllowed(scope, info.target))
        throw new Error("Fork aggregate is outside the authorized scope")
      if (stored && (!endpointAllowed(scope, stored.source) || !endpointAllowed(scope, stored.target)))
        throw new Error("Existing fork is outside the authorized scope")
      for (const id of [info.sourceSessionID, info.targetSessionID]) {
        const exists = Database.use((db) =>
          db.select({ id: SessionTable.id }).from(SessionTable).where(eq(SessionTable.id, id)).get(),
        )
        if (exists && !sessions.has(id)) throw new Error("Fork endpoint is outside the authorized scope")
      }
      if (data.target && (!endpointAllowed(scope, data.target) || data.target.id !== info.targetSessionID))
        throw new Error("Fork target is outside the authorized scope")
      if (data.endpoint && !endpointAllowed(scope, data.endpoint)) throw new Error("Fork relocation is outside scope")
      pendingForks.set(event.aggregateID, info)
      continue
    }
    const info = data.info as Record<string, any> | undefined
    if (definition.type === "session.created" || definition.type === "session.created.next") {
      if (
        !info ||
        !(options?.workspaceImport ? info.projectID === scope.projectID : endpointAllowed(scope, info)) ||
        info.id !== event.aggregateID
      )
        throw new Error("Session creation is outside the authorized scope")
      const existing = Database.use((db) =>
        db.select({ id: SessionTable.id }).from(SessionTable).where(eq(SessionTable.id, info.id)).get(),
      )
      if (existing && !sessions.has(info.id)) throw new Error("Session identity belongs to another scope")
      sessions.add(event.aggregateID)
    }
    if (!sessions.has(event.aggregateID)) throw new Error("Session aggregate is outside the authorized scope")
    if (info) {
      for (const [key, value] of Object.entries(info)) {
        if (key === "projectID" && value !== scope.projectID) throw new Error("Cross-project sync update")
        if (key === "workspaceID" && !options?.workspaceImport && (value ?? undefined) !== scope.workspaceID)
          throw new Error("Cross-workspace sync update")
        if (key === "directory" && scope.directory && value !== scope.directory)
          throw new Error("Cross-directory sync update")
        if (key === "locationID" && scope.locationID && value !== scope.locationID)
          throw new Error("Cross-location sync update")
      }
    }
  }
}

export function grouped<T extends { aggregateID: string; seq: number }>(events: T[]): T[][] {
  const groups = new Map<string, T[]>()
  for (const event of events) {
    const group = groups.get(event.aggregateID) ?? []
    group.push(event)
    groups.set(event.aggregateID, group)
  }
  // Session creations establish project/location rows before lineage; missing
  // source endpoints are still legal when only a retained fork log remains.
  return [...groups]
    .sort(([a], [b]) => Number(a.startsWith("fork_")) - Number(b.startsWith("fork_")) || a.localeCompare(b))
    .map(([, group]) => group.sort((a, b) => a.seq - b.seq))
}

export * as SyncScope from "./scope"
