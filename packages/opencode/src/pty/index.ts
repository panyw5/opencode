import { BusEvent } from "@/bus/bus-event"
import { Bus } from "@/bus"
import { Config } from "@/config/config"
import { InstanceState } from "@/effect/instance-state"
import { EffectBridge } from "@/effect/bridge"
import { lazy } from "@opencode-ai/core/util/lazy"
import { Plugin } from "@/plugin"
import { Shell } from "@/shell/shell"
import type { Proc } from "#pty"
import * as Log from "@opencode-ai/core/util/log"
import { PtyID } from "./schema"
import { Effect, Exit, Fiber, Layer, Context, Schema, Scope, Types } from "effect"
import { LocationLifecycle } from "@/project/location-lifecycle"
import { NonNegativeInt, PositiveInt } from "@opencode-ai/core/schema"
import { createHash } from "node:crypto"
import { Env as PtyEnv } from "./env"

const log = Log.create({ service: "pty" })

const BUFFER_LIMIT = 1024 * 1024 * 2
const BUFFER_CHUNK = 64 * 1024
const encoder = new TextEncoder()

type Socket = {
  readyState: number
  data?: unknown
  send: (data: string | Uint8Array | ArrayBuffer) => void
  close: (code?: number, reason?: string) => void
}

const sock = (ws: Socket) => (ws.data && typeof ws.data === "object" ? ws.data : ws)

type Active = {
  info: Info
  process: Proc
  // Scrollback is held as a chunk list; appending a pty read is O(1) and the
  // buffer is only joined when a snapshot/replay actually needs the text.
  chunks: string[]
  bufferLength: number
  bufferCursor: number
  cursor: number
  // Chunks not yet flushed to subscribers; sends are coalesced per microtask
  // so a burst of pty reads costs one ws.send per client instead of one per read.
  pending: string[]
  flushScheduled: boolean
  subscribers: Map<unknown, Socket>
  lease: Fiber.Fiber<never, never>
}

type State = {
  dir: string
  sessions: Map<PtyID, Active>
  scope: Scope.Scope
}

// WebSocket control frame: 0x00 + UTF-8 JSON.
const meta = (cursor: number) => {
  const json = JSON.stringify({ cursor })
  const bytes = encoder.encode(json)
  const out = new Uint8Array(bytes.length + 1)
  out[0] = 0
  out.set(bytes, 1)
  return out
}

const pty = lazy(() => import("#pty"))

export const Info = Schema.Struct({
  id: PtyID,
  title: Schema.String,
  command: Schema.String,
  args: Schema.Array(Schema.String),
  cwd: Schema.String,
  status: Schema.Literals(["running", "exited"]),
  pid: PositiveInt,
}).annotate({ identifier: "Pty" })

export type Info = Types.DeepMutable<Schema.Schema.Type<typeof Info>>

export const CreateInput = Schema.Struct({
  command: Schema.optional(Schema.String),
  args: Schema.optional(Schema.Array(Schema.String)),
  cwd: Schema.optional(Schema.String),
  title: Schema.optional(Schema.String),
  env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
})

export type CreateInput = Types.DeepMutable<Schema.Schema.Type<typeof CreateInput>>

export const UpdateInput = Schema.Struct({
  title: Schema.optional(Schema.String),
  size: Schema.optional(
    Schema.Struct({
      rows: PositiveInt,
      cols: PositiveInt,
    }),
  ),
})

export type UpdateInput = Types.DeepMutable<Schema.Schema.Type<typeof UpdateInput>>

export class NotFoundError extends Schema.TaggedErrorClass<NotFoundError>()("Pty.NotFoundError", {
  ptyID: PtyID,
}) {}

export const Event = {
  Created: BusEvent.define("pty.created", Schema.Struct({ info: Info })),
  Updated: BusEvent.define("pty.updated", Schema.Struct({ info: Info })),
  Exited: BusEvent.define(
    "pty.exited",
    Schema.Struct({
      id: PtyID,
      exitCode: NonNegativeInt,
      output: Schema.optional(Schema.String),
    }),
  ),
  Deleted: BusEvent.define("pty.deleted", Schema.Struct({ id: PtyID })),
}

export interface Interface {
  readonly list: () => Effect.Effect<Info[]>
  readonly get: (id: PtyID) => Effect.Effect<Info, NotFoundError>
  readonly snapshot: (
    id: PtyID,
    tail?: { limit: number; cursor?: number },
  ) => Effect.Effect<{ info: Info; output: string; cursor: number }, NotFoundError>
  readonly create: (input: CreateInput, options?: { shellEnvResolved?: true }) => Effect.Effect<Info>
  readonly update: (id: PtyID, input: UpdateInput) => Effect.Effect<Info, NotFoundError>
  readonly remove: (id: PtyID) => Effect.Effect<void, NotFoundError>
  readonly resize: (id: PtyID, cols: number, rows: number) => Effect.Effect<void, NotFoundError>
  readonly write: (id: PtyID, data: string) => Effect.Effect<void, NotFoundError>
  readonly connect: (
    id: PtyID,
    ws: Socket,
    cursor?: number,
  ) => Effect.Effect<
    { onMessage: (message: string | ArrayBuffer) => void; onClose: () => void } | undefined,
    NotFoundError
  >
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Pty") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const bus = yield* Bus.Service
    const plugin = yield* Plugin.Service

    const bufferText = (session: Active) => session.chunks.join("")

    function flushSubscribers(session: Active) {
      session.flushScheduled = false
      if (session.pending.length === 0) return
      const data = session.pending.join("")
      session.pending.length = 0
      for (const [key, ws] of session.subscribers.entries()) {
        if (ws.readyState !== 1) {
          session.subscribers.delete(key)
          continue
        }
        if (sock(ws) !== key) {
          session.subscribers.delete(key)
          continue
        }
        try {
          ws.send(data)
        } catch {
          session.subscribers.delete(key)
        }
      }
    }

    function teardown(session: Active) {
      try {
        session.process.kill()
      } catch {}
      for (const [sub, ws] of session.subscribers.entries()) {
        try {
          if (sock(ws) === sub) ws.close()
        } catch {}
      }
      session.subscribers.clear()
    }

    const state = yield* InstanceState.make<State>(
      Effect.fn("Pty.state")(function* (ctx) {
        const state = {
          dir: ctx.directory,
          sessions: new Map<PtyID, Active>(),
          scope: yield* Scope.Scope,
        }

        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            for (const session of state.sessions.values()) {
              teardown(session)
            }
            state.sessions.clear()
          }),
        )

        return state
      }),
    )

    const requireSession = Effect.fn("Pty.requireSession")(function* (id: PtyID) {
      const session = (yield* InstanceState.get(state)).sessions.get(id)
      if (!session) return yield* new NotFoundError({ ptyID: id })
      return session
    })

    const remove = Effect.fn("Pty.remove")(function* (id: PtyID) {
      const s = yield* InstanceState.get(state)
      const session = yield* requireSession(id)
      s.sessions.delete(id)
      log.info("removing session", { id })
      teardown(session)
      // Release the location lease; interruption runs the gate's release
      // finalizer exactly once, and interrupting a finished fiber is a no-op.
      yield* Fiber.interrupt(session.lease).pipe(Effect.ignore)
      yield* bus.publish(Event.Deleted, { id: session.info.id })
    })

    const list = Effect.fn("Pty.list")(function* () {
      const s = yield* InstanceState.get(state)
      return Array.from(s.sessions.values()).map((session) => session.info)
    })

    const get = Effect.fn("Pty.get")(function* (id: PtyID) {
      return (yield* requireSession(id)).info
    })

    const snapshot: Interface["snapshot"] = Effect.fn("Pty.snapshot")(function* (id, tail) {
      const session = yield* requireSession(id)
      if (tail) {
        const chunks: string[] = []
        let remaining = session.cursor === tail.cursor ? 0 : tail.limit
        for (let i = session.chunks.length - 1; i >= 0 && remaining > 0; i--) {
          const chunk = session.chunks[i]
          chunks.push(chunk.slice(-remaining))
          remaining -= chunk.length
        }
        return { info: session.info, output: chunks.reverse().join(""), cursor: session.cursor }
      }
      return {
        info: session.info,
        output: bufferText(session),
        cursor: session.cursor,
      }
    })

    const create = Effect.fn("Pty.create")(function* (input: CreateInput, options?: { shellEnvResolved?: true }) {
      const s = yield* InstanceState.get(state)
      const bridge = yield* EffectBridge.make()
      const cfg = yield* config.get()
      const id = PtyID.ascending()
      const command = input.command || Shell.preferred(cfg.shell)
      const args = input.args ? [...input.args] : []
      if (!input.args && Shell.login(command)) {
        args.push("-l")
      }

      const cwd = input.cwd || s.dir
      const shell = options?.shellEnvResolved ? { env: {} } : yield* plugin.trigger("shell.env", { cwd }, { env: {} })
      const env = PtyEnv.prepare({ env: input.env, plugin: shell.env, inherit: !options?.shellEnvResolved })
      const argv = [command, ...args]
      log.info("pty spawn prepared", {
        ptyID: id,
        shell: Shell.name(command),
        argc: args.length,
        argvLength: argv.reduce((length, arg) => length + arg.length, 0),
        argvFingerprint: createHash("sha256").update(JSON.stringify(argv)).digest("hex").slice(0, 12),
        envEntryCount: Object.keys(env).length,
        shellEnvResolved: options?.shellEnvResolved === true,
      })

      // Take the location lease before spawning and hold it until terminal
      // settlement: `remove` (explicit delete or process exit) interrupts the
      // fiber, and instance teardown interrupts it via the state scope.
      // Lease-first closes the window where idle disposal could tear the
      // instance down between spawn and admission. A spawn failure interrupts
      // the lease fiber below.
      const lease = yield* LocationLifecycle.lease({ directory: s.dir, purpose: "pty" }, Effect.never).pipe(
        Effect.forkIn(s.scope),
      )
      const spawnAttempt = yield* Effect.gen(function* () {
        const { spawn } = yield* Effect.promise(() => pty())
        log.info("pty process spawn requested", { ptyID: id, shell: Shell.name(command), argc: args.length })
        return yield* Effect.sync(() =>
          spawn(command, args, {
            name: "xterm-256color",
            cwd,
            env,
          }),
        )
      }).pipe(Effect.exit)
      if (Exit.isFailure(spawnAttempt)) {
        log.warn("pty process spawn failed", {
          ptyID: id,
          shell: Shell.name(command),
          argc: args.length,
        })
        // Nothing holds the lease yet: undo the pre-taken admission so a failed
        // spawn cannot pin the location with a phantom pty lease.
        yield* Fiber.interrupt(lease)
        return yield* Effect.failCause(spawnAttempt.cause)
      }
      const proc = spawnAttempt.value
      log.info("pty process spawned", { ptyID: id, pid: proc.pid })

      const info = {
        id,
        title: input.title || `Terminal ${id.slice(-4)}`,
        command,
        args,
        cwd,
        status: "running",
        pid: proc.pid,
      } as const
      const session: Active = {
        info,
        process: proc,
        chunks: [],
        bufferLength: 0,
        bufferCursor: 0,
        cursor: 0,
        pending: [],
        flushScheduled: false,
        subscribers: new Map(),
        lease,
      }
      s.sessions.set(id, session)
      proc.onData((chunk) => {
        session.cursor += chunk.length
        session.pending.push(chunk)
        if (!session.flushScheduled) {
          session.flushScheduled = true
          queueMicrotask(() => flushSubscribers(session))
        }

        session.chunks.push(chunk)
        session.bufferLength += chunk.length
        let excess = session.bufferLength - BUFFER_LIMIT
        while (excess > 0 && session.chunks.length > 0) {
          const first = session.chunks[0]
          if (first.length > excess) {
            session.chunks[0] = first.slice(excess)
            session.bufferLength -= excess
            session.bufferCursor += excess
            break
          }
          excess -= first.length
          session.bufferLength -= first.length
          session.bufferCursor += first.length
          session.chunks.shift()
        }
      })
      proc.onExit(({ exitCode }) => {
        if (session.info.status === "exited") return
        log.info("pty session exited", { ptyID: id, exitCode })
        session.info.status = "exited"
        bridge.fork(bus.publish(Event.Exited, { id, exitCode, output: bufferText(session) }))
        bridge.fork(remove(id))
      })
      yield* bus.publish(Event.Created, { info })
      return info
    })

    const update = Effect.fn("Pty.update")(function* (id: PtyID, input: UpdateInput) {
      const session = yield* requireSession(id)
      if (input.title) {
        session.info.title = input.title
      }
      if (input.size) {
        session.process.resize(input.size.cols, input.size.rows)
      }
      yield* bus.publish(Event.Updated, { info: session.info })
      return session.info
    })

    const resize = Effect.fn("Pty.resize")(function* (id: PtyID, cols: number, rows: number) {
      const session = yield* requireSession(id)
      if (session.info.status === "running") {
        session.process.resize(cols, rows)
      }
    })

    const write = Effect.fn("Pty.write")(function* (id: PtyID, data: string) {
      const session = yield* requireSession(id)
      if (session.info.status === "running") {
        session.process.write(data)
      }
    })

    const connect = Effect.fn("Pty.connect")(function* (id: PtyID, ws: Socket, cursor?: number) {
      const session = yield* requireSession(id).pipe(
        Effect.tapError(() =>
          Effect.sync(() => {
            ws.close()
          }),
        ),
      )
      log.info("client connected to session", { id })

      // Deliver queued output to existing subscribers before replaying the
      // scrollback: the replay below already includes those chunks, and
      // sending them again to the new subscriber would duplicate data.
      flushSubscribers(session)

      const sub = sock(ws)
      session.subscribers.delete(sub)
      session.subscribers.set(sub, ws)

      const cleanup = () => {
        session.subscribers.delete(sub)
      }

      const start = session.bufferCursor
      const end = session.cursor
      const from =
        cursor === -1 ? end : typeof cursor === "number" && Number.isSafeInteger(cursor) ? Math.max(0, cursor) : 0

      const buffer = bufferText(session)
      const data = (() => {
        if (!buffer) return ""
        if (from >= end) return ""
        const offset = Math.max(0, from - start)
        if (offset >= buffer.length) return ""
        return buffer.slice(offset)
      })()

      if (data) {
        try {
          for (let i = 0; i < data.length; i += BUFFER_CHUNK) {
            ws.send(data.slice(i, i + BUFFER_CHUNK))
          }
        } catch {
          cleanup()
          ws.close()
          return
        }
      }

      try {
        ws.send(meta(end))
      } catch {
        cleanup()
        ws.close()
        return
      }

      return {
        onMessage: (message: string | ArrayBuffer) => {
          session.process.write(typeof message === "string" ? message : new TextDecoder().decode(message))
        },
        onClose: () => {
          log.info("client disconnected from session", { id })
          cleanup()
        },
      }
    })

    return Service.of({ list, get, snapshot, create, update, remove, resize, write, connect })
  }),
)

export const defaultLayer = layer.pipe(
  Layer.provide(Bus.layer),
  Layer.provide(Plugin.defaultLayer),
  Layer.provide(Config.defaultLayer),
)

export * as Pty from "."
