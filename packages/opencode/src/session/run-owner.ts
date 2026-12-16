import { randomUUID } from "node:crypto"
import { execFileSync } from "node:child_process"
import { and, eq, isNull, sql } from "drizzle-orm"
import { Context, Fiber } from "effect"
import { Database } from "@/storage/db"
import { RunOwnerTable as runs, RunRequestTable as requests } from "./run-owner.sql"
import type { SessionID } from "./schema"
import { SessionTable } from "./session.sql"
import { directorySqlEq } from "@/util/directory-sql"
import type { InstanceContext } from "@/project/instance-context"
import type { WorkspaceID } from "@/control-plane/schema"
import { Writer } from "./run-scope"
import type { Info as SessionStatus } from "./status"

// The nonce distinguishes independent runtimes. The kernel start time lets a
// survivor distinguish a suspended owner from a new process using its PID.
function processStart(pid: number) {
  if (process.platform !== "darwin" && process.platform !== "linux") return
  try {
    const text = execFileSync("/bin/ps", ["-p", String(pid), "-o", "lstart="], {
      encoding: "utf8",
      env: { LC_ALL: "C", TZ: "UTC" },
      timeout: 500,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim()
    const start = Date.parse(`${text} UTC`)
    if (Number.isFinite(start)) return start
  } catch {
    // Identity could not be established. Keep the owner until proven dead.
  }
}

const nonce = randomUUID()
let identity: string | undefined
export function localID() {
  return (identity ??= `${nonce}:${processStart(process.pid) ?? "unknown"}`)
}

export interface Token {
  sessionID: SessionID
  runID: string
  epoch: number
  ownerID: string
  pid: number
  kind: string
}

export function active(sessionID: SessionID): Token | undefined {
  return Database.use((db) =>
    db
      .select({
        sessionID: runs.session_id,
        runID: runs.run_id,
        epoch: runs.epoch,
        ownerID: runs.owner_id,
        pid: runs.pid,
        kind: runs.kind,
      })
      .from(runs)
      .where(and(eq(runs.session_id, sessionID), isNull(runs.released_at)))
      .get(),
  )
}

export function acquire(sessionID: SessionID, kind: string, expected?: Token): Token | undefined {
  const ownerID = localID()
  const observed = expected ?? active(sessionID)
  if (observed && !confirmedDead(observed)) return undefined
  return Database.transaction(
    (db) => {
      const previous = db.select().from(runs).where(eq(runs.session_id, sessionID)).get()
      if (expected && (!previous || previous.released_at !== null)) return undefined
      if (
        previous &&
        previous.released_at === null &&
        (!observed ||
          previous.run_id !== observed.runID ||
          previous.epoch !== observed.epoch ||
          previous.owner_id !== observed.ownerID)
      )
        return undefined
      const row = {
        session_id: sessionID,
        run_id: randomUUID(),
        epoch: (previous?.epoch ?? 0) + 1,
        owner_id: ownerID,
        pid: process.pid,
        kind,
        started_at: Date.now(),
        released_at: null,
        status_snapshot: null,
      }
      db.insert(runs).values(row).onConflictDoUpdate({ target: runs.session_id, set: row }).run()
      if (previous) db.delete(requests).where(eq(requests.run_id, previous.run_id)).run()
      return { sessionID, runID: row.run_id, epoch: row.epoch, ownerID, pid: row.pid, kind }
    },
    { behavior: "immediate", operation: "session run admission" },
  )
}

function matches(token: Token) {
  return and(
    eq(runs.session_id, token.sessionID),
    eq(runs.owner_id, token.ownerID),
    eq(runs.run_id, token.runID),
    eq(runs.epoch, token.epoch),
    isNull(runs.released_at),
  )
}

export function publishStatus(sessionID: SessionID, status: SessionStatus) {
  if (status.type === "idle" || !status.execution) return
  const fiber = Fiber.getCurrent()
  if (!fiber) return
  // An unowned callback must not pick up the token of a successor run.
  const token = Context.getReferenceUnsafe(fiber.context, Writer).tokens.get(sessionID)
  if (!token || token.ownerID !== localID() || token.kind === "recovery") return
  Database.use((db) =>
    db.update(runs).set({ status_snapshot: { runID: token.runID, status } }).where(matches(token)).run(),
  )
}

export function assertCurrent(token: Token) {
  if (
    token.ownerID !== localID() ||
    !Database.use((db) => db.select({ epoch: runs.epoch }).from(runs).where(matches(token)).get())
  ) {
    throw new Error(`Stale session run ${token.runID} at epoch ${token.epoch}`)
  }
}

export function project(token: Token, apply: () => void) {
  // Join SyncEvent's transaction. Direct callers must never commit the permit
  // separately from the guarded write, even across process termination.
  Database.transaction(
    (db) => {
      assertCurrent(token)
      if (token.kind !== "acp") return apply()
      db.run(sql`INSERT INTO session_run_write_guard (run_id) VALUES (${token.runID})`)
      try {
        apply()
      } finally {
        db.run(sql`DELETE FROM session_run_write_guard WHERE run_id = ${token.runID}`)
      }
    },
    { behavior: "immediate", operation: "project session run" },
  )
}

function close(token: Token) {
  return Database.transaction(
    (db) => {
      const released = db
        .update(runs)
        .set({ released_at: Date.now(), status_snapshot: null })
        .where(matches(token))
        .returning({ epoch: runs.epoch })
        .get()
      if (released) db.delete(requests).where(eq(requests.run_id, token.runID)).run()
      return !!released
    },
    { behavior: "immediate", operation: "session run release" },
  )
}

export function release(token: Token) {
  return token.ownerID === localID() && close(token)
}

// A cache hit can delay recovery but never authorize takeover. Revalidate
// periodically in case the PID was reused between two observations.
const verified = new Map<number, { id: string; until: number }>()
export function confirmedDead(token: Pick<Token, "pid" | "ownerID">) {
  if (!Number.isSafeInteger(token.pid) || token.pid <= 0 || token.ownerID === localID()) return false
  try {
    process.kill(token.pid, 0)
  } catch (error) {
    verified.delete(token.pid)
    return (error as NodeJS.ErrnoException).code === "ESRCH"
  }
  const seen = verified.get(token.pid)
  if (seen?.id === token.ownerID && seen.until > performance.now()) return false
  const expected = Number(token.ownerID.split(":")[1])
  if (!Number.isFinite(expected)) return false
  const actual = processStart(token.pid)
  if (actual === undefined) return false
  if (actual !== expected) return true
  verified.set(token.pid, { id: token.ownerID, until: performance.now() + 30_000 })
  return false
}

export function belongsTo(ctx: InstanceContext, workspace?: WorkspaceID) {
  return and(
    directorySqlEq(SessionTable.directory, ctx.directory),
    eq(SessionTable.project_id, ctx.project.id),
    workspace ? eq(SessionTable.workspace_id, workspace) : isNull(SessionTable.workspace_id),
  )
}

export function runningIn(ctx: InstanceContext, workspace?: WorkspaceID) {
  return Database.use((db) =>
    db
      .select({
        sessionID: runs.session_id,
        runID: runs.run_id,
        epoch: runs.epoch,
        ownerID: runs.owner_id,
        pid: runs.pid,
        kind: runs.kind,
      })
      .from(runs)
      .innerJoin(SessionTable, eq(SessionTable.id, runs.session_id))
      .where(and(isNull(runs.released_at), belongsTo(ctx, workspace)))
      .all(),
  )
}

export function runningStatusIn(ctx: InstanceContext, workspace?: WorkspaceID) {
  return Database.use((db) =>
    db
      .select({
        sessionID: runs.session_id,
        runID: runs.run_id,
        epoch: runs.epoch,
        pid: runs.pid,
        ownerID: runs.owner_id,
        kind: runs.kind,
        snapshot: runs.status_snapshot,
      })
      .from(runs)
      .innerJoin(SessionTable, eq(SessionTable.id, runs.session_id))
      .where(and(isNull(runs.released_at), belongsTo(ctx, workspace)))
      .all(),
  ).map(({ snapshot, ...owner }) => ({
    ...owner,
    // Older processes can reuse the owner row without clearing the new column.
    status: snapshot?.runID === owner.runID ? snapshot.status : undefined,
  }))
}
