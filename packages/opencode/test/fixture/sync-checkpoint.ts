import { Database, eq } from "@/storage/db"
import { WorkspaceTable } from "@/control-plane/workspace.sql"
import { WorkspaceID } from "@/control-plane/schema"

// Empty authenticated authority for proxy-only tests, not a legacy log reply.
export function emptyCheckpoint(url: URL) {
  const id = WorkspaceID.make(url.searchParams.get("workspace")!)
  const workspace = Database.use((db) => db.select().from(WorkspaceTable).where(eq(WorkspaceTable.id, id)).get())
  if (!workspace) throw new Error("Checkpoint fixture workspace is missing")
  return {
    version: 1,
    projectID: workspace.project_id,
    workspaceID: id,
    manifest: {},
    sessions: [],
    forks: [],
    boundaries: [],
  }
}
