import { randomUUID } from "node:crypto"
import { and, eq, isNotNull, isNull, lte, ne, or } from "drizzle-orm"
import { Effect } from "effect"
import * as Log from "@opencode-ai/core/util/log"
import { Database } from "@/storage/db"
import * as Owner from "@/session/run-owner"
import type { SessionID } from "@/session/schema"
import type { Info } from "./shell"
import { ShellTable as shells } from "./shell.sql"

const log = Log.create({ service: "background-shell.registry" })
type Action = NonNullable<typeof shells.$inferSelect.request>

export function registry(location: string) {
  // Separate instance lifetimes even when several service layers share a PID.
  const owner = `${Owner.localID()}:${randomUUID()}`
  const here = eq(shells.location, location)
  const owned = and(here, eq(shells.owner_id, owner))
  const key = (id: string) => and(here, eq(shells.id, id))

  const dirty = new Map<string, Info>()
  const running = new Set<string>()

  function write(info: Info) {
    Database.use((db) => {
      if (!info.background && info.status !== "running") {
        db.delete(shells)
          .where(and(owned, eq(shells.id, info.id)))
          .run()
        return
      }
      // Foreground commands only need an address for a promotion request.
      const snapshot = info.background ? info : null
      db.insert(shells)
        .values({
          id: info.id,
          session_id: info.sessionID,
          location,
          owner_id: owner,
          pid: process.pid,
          info: snapshot,
        })
        .onConflictDoUpdate({ target: shells.id, set: { info: snapshot }, setWhere: owned })
        .run()
    })
  }

  // A busy database must never interrupt the local exit subscriber or strand a live PTY.
  function save(info: Info) {
    if (info.ptyID && info.status === "running") running.add(info.id)
    else running.delete(info.id)
    try {
      write(info)
      dirty.delete(info.id)
    } catch {
      if (!dirty.has(info.id)) log.warn("shell snapshot write deferred", { id: info.id })
      dirty.set(info.id, info)
    }
  }

  function sync() {
    for (const info of dirty.values()) save(info)
    return running
  }

  function list(sessionID?: SessionID) {
    const rows = Database.use((db) =>
      db
        .select()
        .from(shells)
        .where(and(here, ne(shells.owner_id, owner), sessionID ? eq(shells.session_id, sessionID) : undefined))
        .all(),
    )
    const result: Info[] = []
    const dead = new Set<string>()
    for (const row of rows) {
      if (dead.has(row.owner_id)) continue
      if (Owner.confirmedDead({ ownerID: row.owner_id, pid: row.pid })) {
        dead.add(row.owner_id)
        log.info("discarding dead shell owner", { pid: row.pid })
        Database.use((db) =>
          db
            .delete(shells)
            .where(and(here, eq(shells.owner_id, row.owner_id)))
            .run(),
        )
        continue
      }
      if (row.info?.background) result.push(row.info)
    }
    return result
  }

  const request = Effect.fn("BackgroundShell.request")(function* (id: string, action: Action) {
    const row = Database.use((db) => db.select().from(shells).where(key(id)).get())
    if (
      !row ||
      row.owner_id === owner ||
      row.info?.observed ||
      Owner.confirmedDead({ ownerID: row.owner_id, pid: row.pid })
    )
      return
    if (action === "stop" && !row.info?.background) return
    if (row.info && (action === "background" || row.info.status !== "running")) return row.info
    const target = and(key(id), eq(shells.owner_id, row.owner_id))
    const deadline = Database.transaction(
      (db) => {
        const now = Date.now()
        return db
          .update(shells)
          .set({ request: action, deadline: now + 5000 })
          .where(and(target, or(isNull(shells.request), lte(shells.deadline, now))))
          .returning({ deadline: shells.deadline })
          .get()?.deadline
      },
      { behavior: "immediate", operation: "background shell control" },
    )
    if (!deadline) return
    log.info("forwarded shell control", { id, action, pid: row.pid })
    while (Date.now() < deadline) {
      yield* Effect.sleep(75)
      const next = Database.use((db) => db.select().from(shells).where(target).get())
      if (!next) return
      if (next.info && (action === "background" || next.info.status !== "running")) {
        log.info("shell control confirmed", { id, action, status: next.info.status })
        return next.info
      }
      if (next.deadline !== deadline) return
    }
    log.warn("shell control timed out", { id, action })
  })

  function pending() {
    return Database.use((db) =>
      db
        .select({ id: shells.id, action: shells.request, deadline: shells.deadline })
        .from(shells)
        .where(and(owned, isNotNull(shells.request)))
        .all(),
    )
  }

  function acknowledge(id: string, deadline: number) {
    if (dirty.has(id)) return
    Database.use((db) =>
      db
        .update(shells)
        .set({ request: null, deadline: null })
        .where(and(owned, eq(shells.id, id), eq(shells.deadline, deadline)))
        .run(),
    )
  }

  function close(retry = 0) {
    try {
      Database.use((db) => db.delete(shells).where(owned).run())
    } catch {
      if (!retry) log.warn("shell owner cleanup deferred", { pid: process.pid })
      setTimeout(() => close(retry + 1), Math.min(30_000, 1000 * (retry + 1))).unref()
    }
  }

  return { save, sync, list, request, pending, acknowledge, close }
}
