import { and, eq, isNull, sql, type SQL } from "drizzle-orm"
import { directorySqlEq } from "@/util/directory-sql"
import type { ProjectID, LocationID } from "@/project/schema"
import type { WorkspaceID } from "@/control-plane/schema"
import { SessionTable } from "./session.sql"
import { SessionForkTable } from "./lineage.sql"

export type Scope = {
  projectID: ProjectID
  workspaceID?: WorkspaceID
  directory?: string
  locationID?: LocationID
}

export function sessionScope(scope: Scope): SQL {
  return and(
    eq(SessionTable.project_id, scope.projectID),
    scope.workspaceID ? eq(SessionTable.workspace_id, scope.workspaceID) : isNull(SessionTable.workspace_id),
    scope.directory ? directorySqlEq(SessionTable.directory, scope.directory) : undefined,
    scope.locationID ? eq(SessionTable.location_id, scope.locationID) : undefined,
  )!
}

export function endpointScope(scope: Scope, side: "source" | "target"): SQL {
  // Paths are fixed schema keys, not user values. Literal paths allow SQLite
  // to use the corresponding source/target scope expression indexes.
  const field = (key: string) => sql`json_extract(${SessionForkTable.data}, ${sql.raw(`'$.${side}.${key}'`)})`
  return and(
    sql`${field("projectID")} = ${scope.projectID}`,
    scope.workspaceID ? sql`${field("workspaceID")} = ${scope.workspaceID}` : sql`${field("workspaceID")} IS NULL`,
    scope.directory ? directorySqlEq(field("directory"), scope.directory) : undefined,
    scope.locationID ? sql`${field("locationID")} = ${scope.locationID}` : undefined,
  )!
}

export function forkScope(scope: Scope): SQL {
  return and(
    endpointScope(scope, "source"),
    endpointScope(scope, "target"),
    sql`NOT EXISTS (SELECT 1 FROM ${SessionTable} WHERE ${SessionTable.id} = ${SessionForkTable.source_session_id} AND NOT coalesce(${sessionScope(scope)}, 0))`,
    sql`NOT EXISTS (SELECT 1 FROM ${SessionTable} WHERE ${SessionTable.id} = ${SessionForkTable.target_session_id} AND NOT coalesce(${sessionScope(scope)}, 0))`,
  )!
}
