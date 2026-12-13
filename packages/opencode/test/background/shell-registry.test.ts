import { expect } from "bun:test"
import { Effect, Fiber, Layer } from "effect"
import { eq } from "drizzle-orm"
import { registry } from "@/background/shell-registry"
import { ShellTable } from "@/background/shell.sql"
import { BackgroundShell, type Info } from "@/background/shell"
import { WorkspaceID } from "@/control-plane/schema"
import { WorkspaceRef } from "@/effect/instance-ref"
import { SessionID } from "@/session/schema"
import { Database } from "@/storage/db"
import { pollWithTimeout, testEffect } from "../lib/effect"

const it = testEffect(Layer.empty)

testEffect(BackgroundShell.defaultLayer).instance(
  "workspace selection is independent of first access in a directory",
  () =>
    Effect.gen(function* () {
      const service = yield* BackgroundShell.Service
      const workspace = WorkspaceID.ascending()
      const { shell } = fixture()
      expect(yield* service.list()).toEqual([])
      yield* service.upsertObserved(shell).pipe(Effect.provideService(WorkspaceRef, workspace))
      expect(yield* service.list()).toEqual([])
      expect(yield* service.get(shell.id)).toBeUndefined()
      expect(yield* service.setBackground(shell.id)).toBeUndefined()
      const items = yield* service.list().pipe(Effect.provideService(WorkspaceRef, workspace))
      expect(items.map((item) => item.id)).toEqual([shell.id])
    }),
)

function fixture() {
  const location = crypto.randomUUID()
  const owner = registry(location)
  const peer = registry(location)
  const shell: Info = {
    id: crypto.randomUUID(),
    sessionID: SessionID.descending(),
    command: "sleep 5",
    cwd: "/",
    startedAt: Date.now(),
    background: true,
    status: "running",
  }
  return { owner, peer, shell }
}

it.live("isolates shell snapshots, rejects observed controls and removes disposed owners", () =>
  Effect.gen(function* () {
    const { owner, peer, shell } = fixture()
    yield* Effect.addFinalizer(() => Effect.sync(owner.close))
    owner.save({ ...shell, observed: true })
    expect(peer.list(shell.sessionID)).toEqual([{ ...shell, observed: true }])
    expect(peer.list(SessionID.descending())).toEqual([])
    expect(registry("elsewhere").list()).toEqual([])
    expect(yield* peer.request(shell.id, "stop")).toBeUndefined()
    expect(owner.pending()).toEqual([])
    owner.close()
    expect(peer.list()).toEqual([])
  }),
)

it.live("foreground address stays private and a snapshot update preserves pending control", () =>
  Effect.gen(function* () {
    const { owner, peer, shell } = fixture()
    yield* Effect.addFinalizer(() => Effect.sync(owner.close))
    owner.save({ ...shell, background: false })
    expect(peer.list()).toEqual([])
    const task = yield* peer.request(shell.id, "background").pipe(Effect.forkChild)
    const request = yield* pollWithTimeout(
      Effect.sync(() => owner.pending()[0]),
      "missing promotion",
    )
    expect(request.action).toBe("background")
    expect(yield* peer.request(shell.id, "stop")).toBeUndefined()
    owner.save(shell)
    expect(owner.pending()).toEqual([request])
    owner.acknowledge(shell.id, request.deadline ?? 0)
    expect(yield* Fiber.join(task)).toEqual(shell)
    expect(owner.pending()).toEqual([])
  }),
)

it.live("discards an unreachable owner without claiming the PTY", () =>
  Effect.gen(function* () {
    const { owner, peer, shell } = fixture()
    yield* Effect.addFinalizer(() => Effect.sync(owner.close))
    owner.save(shell)
    Database.use((db) => db.update(ShellTable).set({ pid: 2147483647 }).where(eq(ShellTable.id, shell.id)).run())
    expect(peer.list()).toEqual([])
    expect(yield* peer.request(shell.id, "stop")).toBeUndefined()
  }),
)
