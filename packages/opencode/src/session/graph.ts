import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { realpathSync } from "node:fs"
import { forksOnFirstInput, supportsAcpHistory, supportsCliHistory } from "@opencode-ai/util/cli-capabilities"
import { toLogicalPath } from "@opencode-ai/core/util/path"
import { Effect } from "effect"
import { sql, eq, and, inArray, or } from "drizzle-orm"
import { Database } from "@/storage/db"
import { InstanceState } from "@/effect/instance-state"
import { InstanceRef } from "@/effect/instance-ref"
import { ProjectLocation } from "@/project/location"
import type { ProjectID, LocationID } from "@/project/schema"
import { SessionID } from "./schema"
import { SessionTable } from "./session.sql"
import { SessionForkTable } from "./lineage.sql"
import { SyncReplicaTable } from "@/sync/event.sql"
import { ForkError } from "./fork-schema"
import { SessionStatus } from "./status"
import { endpointScope, sessionScope, type Scope } from "./graph-scope"
import * as Graph from "./graph-schema"
import * as Log from "@opencode-ai/core/util/log"

const log = Log.create({ service: "session.graph" })
const secret = randomBytes(32)
export type Query = {
  focus?: SessionID
  scope?: "directory" | "location" | "project"
  projectID?: ProjectID
  locationID?: LocationID
  direction?: "ancestors" | "descendants" | "both"
  relationTypes?: string
  depth?: number
  limit?: number
  cursor?: string
}

export const currentScope = (query: Pick<Query, "scope" | "projectID" | "locationID"> = {}) =>
  Effect.gen(function* () {
    const ctx = yield* InstanceState.context
    if (query.projectID && query.projectID !== ctx.project.id)
      throw new ForkError({ code: "GRAPH_SCOPE", message: "Project is outside the current request scope" })
    const scope: Scope = { projectID: ctx.project.id, workspaceID: yield* InstanceState.workspaceID }
    if (query.locationID) {
      const location = ProjectLocation.getByID(query.locationID)
      if (!location || location.projectID !== ctx.project.id)
        throw new ForkError({ code: "GRAPH_SCOPE", message: "Location is outside the current project" })
      scope.locationID = location.id
    }
    if (!query.scope || query.scope === "directory") scope.directory = toLogicalPath(realpathSync(ctx.directory))
    if (query.scope === "location") scope.locationID ??= ctx.location.id
    return scope
  })

type Light = {
  advisor: string | null
  id: SessionID
  title: string
  projectID: Scope["projectID"]
  locationID: Scope["locationID"] | null
  workspaceID: Scope["workspaceID"] | null
  directory: string
  archived: number | null
  kind: Graph.Node["kind"]
}
const light = {
  advisor: sql<string | null>`json_extract(${SessionTable.metadata}, '$.channel.advisor')`,
  id: SessionTable.id,
  title: SessionTable.title,
  projectID: SessionTable.project_id,
  locationID: SessionTable.location_id,
  workspaceID: SessionTable.workspace_id,
  directory: SessionTable.directory,
  archived: SessionTable.time_archived,
  kind: sql<Graph.Node["kind"]>`CASE
    WHEN json_extract(${SessionTable.metadata}, '$.external') IS NOT NULL THEN 'consultation'
    WHEN json_extract(${SessionTable.metadata}, '$.channel.kind') = 'cli' THEN 'cli'
    WHEN json_extract(${SessionTable.metadata}, '$.channel') IS NOT NULL THEN 'acp'
    WHEN ${SessionTable.parent_id} IS NOT NULL THEN 'subagent'
    WHEN NOT EXISTS (SELECT 1 FROM message AS gm WHERE gm.session_id = "session"."id")
      AND EXISTS (SELECT 1 FROM session_message AS gv WHERE gv.session_id = "session"."id") THEN 'v2'
    ELSE 'native' END`,
}

export function capabilities(kind: Graph.Node["kind"], blocked?: string, advisor?: string | null): Graph.Capabilities {
  const local = ["before", "after", "local-snapshot"] as const
  return {
    strategies: [
      {
        strategy: "native-copy",
        availability: blocked || !["native", "subagent"].includes(kind) ? "unavailable" : "check-required",
        anchors: local,
        reason:
          blocked ?? (kind === "native" || kind === "subagent" ? "HISTORY_VALIDATION_REQUIRED" : "NOT_NATIVE_HISTORY"),
        restart: "supported",
      },
      {
        strategy: "acp-native",
        availability: !blocked && kind === "acp" ? "check-required" : "unavailable",
        anchors: supportsAcpHistory(advisor) ? [...local, "agent-tail"] : ["agent-tail"],
        reason: blocked ?? (kind === "acp" ? "NEGOTIATION_REQUIRED" : "NOT_ACP_CHANNEL"),
        restart: "check-required",
      },
      {
        strategy: "cli-native",
        availability: !blocked && kind === "cli" && supportsCliHistory(advisor) ? "check-required" : "unavailable",
        anchors: supportsCliHistory(advisor) ? local : [],
        reason: blocked ?? (kind !== "cli" ? "NOT_CLI_CHANNEL" : !supportsCliHistory(advisor) ? "FORK_UNSUPPORTED" : forksOnFirstInput(advisor) ? "TAIL_FORK_ON_FIRST_INPUT" : "HISTORY_VALIDATION_REQUIRED"),
        restart: "check-required",
      },
      {
        strategy: "context-seed",
        availability: blocked ? "unavailable" : "check-required",
        anchors: local,
        reason: blocked ?? "PREVIEW_AND_CONSENT_REQUIRED",
        restart: "supported",
      },
    ],
    warnings: [
      "Shared disk files are not isolated by forking",
      "Creation revalidates history and negotiated capabilities",
    ],
    revalidateOnCreate: true,
  }
}

function sign(value: unknown) {
  const body = Buffer.from(JSON.stringify(value)).toString("base64url")
  return `${body}.${createHmac("sha256", secret).update(body).digest("base64url")}`
}
function readCursor(cursor: string): { query: string; version: string; offset: number } {
  try {
    if (cursor.length > 2048) throw new Error()
    const [body, mac, extra] = cursor.split(".")
    const expected = createHmac("sha256", secret).update(body).digest()
    const actual = Buffer.from(mac, "base64url")
    if (extra || actual.length !== expected.length || !timingSafeEqual(expected, actual)) throw new Error()
    const value = JSON.parse(Buffer.from(body, "base64url").toString())
    if (!Number.isSafeInteger(value.offset) || value.offset < 0) throw new Error()
    return value
  } catch {
    throw new ForkError({ code: "GRAPH_CURSOR_INVALID", message: "Invalid graph cursor; start a new snapshot" })
  }
}

function cte(scope: Scope, relations: Graph.Relation[]) {
  const types = sql.join(
    relations.map((type) => sql`${type}`),
    sql`, `,
  )
  return sql`WITH RECURSIVE
    allowed(id) AS MATERIALIZED (
      SELECT ${SessionTable.id} FROM ${SessionTable} WHERE ${sessionScope(scope)}
      UNION SELECT ${SessionForkTable.source_session_id} FROM ${SessionForkTable}
        WHERE ${endpointScope(scope, "source")} AND NOT EXISTS
          (SELECT 1 FROM ${SessionTable} WHERE ${SessionTable.id} = ${SessionForkTable.source_session_id})
      UNION SELECT ${SessionForkTable.target_session_id} FROM ${SessionForkTable}
        WHERE ${endpointScope(scope, "target")} AND NOT EXISTS
          (SELECT 1 FROM ${SessionTable} WHERE ${SessionTable.id} = ${SessionForkTable.target_session_id})
    ),
    relations(id, source, target, type) AS (
      SELECT ${SessionForkTable.id}, ${SessionForkTable.source_session_id}, ${SessionForkTable.target_session_id}, 'fork'
        FROM ${SessionForkTable}
      UNION
      SELECT json_extract(b.value, '$.id'), json_extract(b.value, '$.source'), json_extract(b.value, '$.target'), 'fork'
        FROM ${SyncReplicaTable}, json_each(${SyncReplicaTable.boundaries}) b
        WHERE ${SyncReplicaTable.project_id} = ${scope.projectID} AND ${SyncReplicaTable.workspace_id} = ${scope.workspaceID ?? ""}
      UNION
      SELECT 'parent:' || ${SessionTable.id}, ${SessionTable.parent_id}, ${SessionTable.id},
        CASE WHEN json_extract(${SessionTable.metadata}, '$.external') IS NOT NULL THEN 'consultation' ELSE 'subagent' END
        FROM ${SessionTable} WHERE ${SessionTable.parent_id} IS NOT NULL
    ),
    edges AS MATERIALIZED (SELECT * FROM relations WHERE type IN (${types}) AND
      (source IN (SELECT id FROM allowed) OR target IN (SELECT id FROM allowed)))`
}

type RawEdge = { id: string; source: SessionID; target: SessionID; type: Graph.Relation }
function edgeDTO(db: Database.TxOrDb, edges: RawEdge[], allowed: Set<string>): Graph.Edge[] {
  const ids = edges.filter((edge) => edge.type === "fork").map((edge) => edge.id)
  const forks = new Map(
    ids.length
      ? db
          .select({ id: SessionForkTable.id, data: SessionForkTable.data })
          .from(SessionForkTable)
          .where(inArray(SessionForkTable.id, ids as (typeof SessionForkTable.$inferSelect.id)[]))
          .all()
          .map((row) => [row.id as string, row.data])
      : [],
  )
  return edges.map((edge) => {
    const fork = forks.get(edge.id)
    if (!fork || !allowed.has(edge.source) || !allowed.has(edge.target)) return edge
    return {
      ...edge,
      strategy: fork.strategy,
      anchor: fork.requestedAnchor,
      resolvedAnchor: fork.resolvedAnchor,
      precision: fork.resolvedAnchor.precision,
      status: fork.status,
      revision: fork.revision,
    }
  })
}

// Only metadata and endpoint IDs are selected. No Session.get/messages, history
// materialization, sidebar cache, or adapter process is involved in graph reads.
export function query(input: Query, scope: Scope, statuses = new Map<SessionID, SessionStatus.Info>()): Graph.Page {
  const depth = input.depth ?? 2
  const limit = input.limit ?? 100
  if (!Number.isInteger(depth) || depth < 0 || depth > 32 || !Number.isInteger(limit) || limit < 1 || limit > 1000)
    throw new ForkError({ code: "GRAPH_LIMIT", message: "Graph depth must be 0..32 and limit 1..1000" })
  const relations = [
    ...new Set(input.relationTypes?.split(",") ?? ["fork", "subagent", "consultation"]),
  ].sort() as Graph.Relation[]
  if (!relations.length || relations.some((type) => !["fork", "subagent", "consultation"].includes(type)))
    throw new ForkError({ code: "GRAPH_RELATION", message: "Unknown graph relation type" })
  const direction = input.direction ?? "both"
  const queryID = createHash("sha256")
    .update(JSON.stringify([scope, input.focus, direction, relations, depth, limit]))
    .digest("hex")
  return Database.transaction((db) => {
    const started = performance.now()
    const base = cte(scope, relations)
    // The old database-wide clock made an unrelated project's writer expire
    // every cursor. Fingerprint only scoped metadata and incident boundaries,
    // including access changes but never selecting restricted titles/content.
    const scopedNodes = db.select(light).from(SessionTable).where(sessionScope(scope)).orderBy(SessionTable.id).all()
    const nodeRead = performance.now()
    const scopedForks = db.all(sql`${base} SELECT id, revision FROM session_fork
      WHERE source_session_id IN (SELECT id FROM allowed) OR target_session_id IN (SELECT id FROM allowed) ORDER BY id`)
    const scopedEdges = db.all(sql`${base} SELECT * FROM edges ORDER BY id`)
    const access =
      db.all(sql`${base} SELECT ${SessionTable.id}, CASE WHEN ${sessionScope(scope)} THEN 1 ELSE 0 END AS allowed
      FROM ${SessionTable} WHERE ${SessionTable.id} IN (SELECT source FROM edges UNION SELECT target FROM edges) ORDER BY ${SessionTable.id}`)
    const snapshotRead = performance.now()
    const idsInScope = new Set(scopedNodes.map((node) => node.id))
    const snapshotVersion = createHmac("sha256", secret)
      .update(
        JSON.stringify([
          scopedNodes,
          scopedForks,
          scopedEdges,
          access,
          scope.directory ? [...statuses].filter(([id]) => idsInScope.has(id)).sort() : [],
        ]),
      )
      .digest("hex")
    const cursor = input.cursor ? readCursor(input.cursor) : undefined
    if (cursor && cursor.query !== queryID)
      throw new ForkError({ code: "GRAPH_CURSOR_SCOPE", message: "Cursor belongs to another graph query or scope" })
    if (cursor && cursor.version !== snapshotVersion)
      throw new ForkError({ code: "GRAPH_SNAPSHOT_EXPIRED", message: "Graph changed; reconcile from the first page" })
    if (input.focus && !db.all(sql`${base} SELECT id FROM allowed WHERE id = ${input.focus}`).length)
      throw new ForkError({ code: "GRAPH_NOT_FOUND", message: "Focus is not available in this scope" })
    const incoming = sql`SELECT e.source, walk.depth + 1 FROM walk JOIN edges e ON e.target = walk.id
      WHERE walk.depth < ${depth} AND walk.id IN (SELECT id FROM allowed)`
    const outgoing = sql`SELECT e.target, walk.depth + 1 FROM walk JOIN edges e ON e.source = walk.id
      WHERE walk.depth < ${depth} AND walk.id IN (SELECT id FROM allowed)`
    // Separate equality joins let SQLite index each direction; an OR join
    // scans every edge for every visited node in a wide family.
    const expand =
      direction === "ancestors" ? incoming : direction === "descendants" ? outgoing : sql`${incoming} UNION ${outgoing}`
    const walk = input.focus
      ? sql`${base}, walk(id, depth) AS (
          SELECT ${input.focus}, 0 UNION
          ${expand}
        ), ancestors(id, depth) AS (
          SELECT ${input.focus}, 0 UNION
          SELECT e.source, ancestors.depth + 1 FROM ancestors JOIN edges e ON e.target = ancestors.id
            WHERE ancestors.depth < 32 AND ancestors.id IN (SELECT id FROM allowed)
        ), candidates AS (
          SELECT id, min(depth) AS distance, 0 AS priority FROM ancestors GROUP BY id
          UNION ALL SELECT id, min(depth), 1 FROM walk WHERE id NOT IN (SELECT id FROM ancestors) GROUP BY id
        )`
      : sql`${base}, candidates AS (
          SELECT id, 0 AS distance, 0 AS priority FROM allowed
          UNION SELECT source, 1, 1 FROM edges WHERE source NOT IN (SELECT id FROM allowed)
          UNION SELECT target, 1, 1 FROM edges WHERE target NOT IN (SELECT id FROM allowed)
        )`
    const selected = db.all<{ id: SessionID; distance: number; priority: number }>(sql`${walk}
      SELECT * FROM candidates ORDER BY priority, distance, id LIMIT ${limit + 1} OFFSET ${cursor?.offset ?? 0}`)
    const traversalRead = performance.now()
    const more = selected.length > limit
    const page = selected.slice(0, limit)
    const ids = page.map((item) => item.id)
    const prefix = sql`SELECT id FROM candidates ORDER BY priority, distance, id LIMIT ${(cursor?.offset ?? 0) + ids.length}`
    const allowed = new Set(
      db.all<{ id: string }>(sql`${walk} SELECT id FROM allowed WHERE id IN (${prefix})`).map((row) => row.id),
    )
    const rows = ids.length
      ? db
          .select(light)
          .from(SessionTable)
          .where(and(inArray(SessionTable.id, ids), sessionScope(scope)))
          .all()
      : []
    const byID = new Map(rows.map((row) => [row.id, row]))
    const placeholders = ids.length
      ? db.select({ id: SessionTable.id }).from(SessionTable).where(inArray(SessionTable.id, ids)).all()
      : []
    const existing = new Set(placeholders.map((row) => row.id))
    const forks = ids.length
      ? db
          .select({
            target: SessionForkTable.target_session_id,
            id: SessionForkTable.id,
            status: SessionForkTable.status,
            phase: sql<string>`json_extract(${SessionForkTable.data}, '$.phase')`,
          })
          .from(SessionForkTable)
          .where(inArray(SessionForkTable.target_session_id, ids))
          .all()
      : []
    const targetForks = new Map(forks.map((row) => [row.target, row]))
    // Edges reference only nodes in this snapshot prefix. Across pages clients
    // merge by ID; a boundary edge arrives with its second endpoint, not lost.
    const rawEdges = ids.length
      ? db.all<RawEdge>(sql`${walk} SELECT * FROM edges
      WHERE source IN (${prefix}) AND target IN (${prefix})
      AND (source IN (${sql.join(
        ids.map((id) => sql`${id}`),
        sql`,`,
      )}) OR target IN (${sql.join(
        ids.map((id) => sql`${id}`),
        sql`,`,
      )}))`)
      : []
    const counts = new Map(
      db
        .all<{ id: SessionID; incoming: number; outgoing: number }>(
          sql`${walk}
      SELECT c.id,
        (SELECT count(*) FROM edges WHERE target = c.id AND source NOT IN (${prefix})) AS incoming,
        (SELECT count(*) FROM edges WHERE source = c.id AND target NOT IN (${prefix})) AS outgoing
      FROM candidates c ORDER BY priority, distance, id LIMIT ${limit} OFFSET ${cursor?.offset ?? 0}`,
        )
        .map((row) => [row.id, row]),
    )
    const nodes: Graph.Node[] = page.map(({ id }) => {
      const row: Light | undefined = byID.get(id)
      const deleted =
        !row &&
        db
          .select({ id: SessionForkTable.id })
          .from(SessionForkTable)
          .where(
            or(
              and(
                eq(SessionForkTable.source_session_id, id),
                sql`json_extract(${SessionForkTable.data}, '$.sourceDeleted') IS NOT NULL`,
              ),
              and(
                eq(SessionForkTable.target_session_id, id),
                sql`json_extract(${SessionForkTable.data}, '$.targetDeleted') IS NOT NULL`,
              ),
            ),
          )
          .limit(1)
          .get()
      const access = row
        ? "live"
        : !allowed.has(id) || existing.has(id)
          ? "restricted"
          : deleted
            ? "deleted"
            : "missing"
      const fork = targetForks.get(id)
      return {
        id,
        kind: row?.kind ?? "unknown",
        access,
        ...(row
          ? {
              title: row.title,
              projectID: row.projectID,
              locationID: row.locationID ?? undefined,
              workspaceID: row.workspaceID ?? undefined,
              directory: row.directory,
              archived: row.archived !== null,
            }
          : {}),
        runtime: row && scope.directory ? (statuses.get(id)?.type ?? "idle") : "unknown",
        openable: !!row,
        ...(row && fork ? { fork: { id: fork.id, status: fork.status, phase: fork.phase } } : {}),
        capabilities: capabilities(
          row?.kind ?? "unknown",
          access !== "live" ? access.toUpperCase() : fork && fork.status !== "ready" ? "FORK_NOT_READY" : undefined,
          row?.advisor,
        ),
        unexpanded:
          access === "restricted"
            ? { incoming: 0, outgoing: 0 }
            : { incoming: counts.get(id)?.incoming ?? 0, outgoing: counts.get(id)?.outgoing ?? 0 },
      }
    })
    const ancestorRows = input.focus
      ? db.all<{ id: SessionID; depth: number }>(
          sql`${walk} SELECT id, min(depth) AS depth FROM ancestors GROUP BY id ORDER BY depth, id LIMIT 1001`,
        )
      : []
    const ancestors = ancestorRows.slice(0, 1000).map((row) => row.id)
    const ancestorsTruncated = ancestorRows.length > 1000 || ancestorRows.some((row) => row.depth === 32)
    // Paths are limited to nodes already handed to the caller; the remaining
    // path can be fetched via pagination, or refocused at the boundary node.
    const ancestorSet = new Set(ancestors)
    const ancestorEdges = rawEdges.filter((edge) => ancestorSet.has(edge.source) && ancestorSet.has(edge.target))
    log.debug("query", {
      nodes: nodes.length,
      edges: rawEdges.length,
      depth,
      more,
      nodeReadMs: nodeRead - started,
      snapshotReadMs: snapshotRead - nodeRead,
      traversalMs: traversalRead - snapshotRead,
      remainingMs: performance.now() - traversalRead,
    })
    return {
      nodes,
      edges: edgeDTO(db, rawEdges, allowed),
      ancestors: ancestors.filter((id) => ids.includes(id)),
      ancestorEdges: edgeDTO(db, ancestorEdges, allowed),
      ancestorsTruncated,
      snapshotVersion,
      truncated: more || nodes.some((node) => node.unexpanded.incoming + node.unexpanded.outgoing > 0),
      ...(more
        ? { nextCursor: sign({ query: queryID, version: snapshotVersion, offset: (cursor?.offset ?? 0) + limit }) }
        : {}),
    }
  })
}

export const read = (input: Query, status: SessionStatus.Interface) =>
  Effect.gen(function* () {
    const scope = yield* currentScope(input)
    const ctx = yield* InstanceState.context
    const statuses = yield* status
      .list()
      .pipe(Effect.provideService(InstanceRef, { ...ctx, directory: toLogicalPath(realpathSync(ctx.directory)) }))
    return query(input, scope, statuses)
  })

export const nodeCapabilities = (id: SessionID) =>
  Effect.gen(function* () {
    const scope = yield* currentScope()
    return query({ focus: id, depth: 0, limit: 1 }, scope).nodes[0].capabilities
  })

export * as SessionGraph from "./graph"
