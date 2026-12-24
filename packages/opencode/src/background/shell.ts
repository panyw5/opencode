import { BusEvent } from "@/bus/bus-event"
import { Bus } from "@/bus"
import { Config } from "@/config/config"
import { InstanceState } from "@/effect/instance-state"
import { Identifier } from "@/id/id"
import { Pty } from "@/pty"
import { PtyID } from "@/pty/schema"
import { Shell } from "@/shell/shell"
import { SessionID, MessageID } from "@/session/schema"
import { Deferred, Effect, Layer, Context, Schema, Scope, Stream, Types } from "effect"
import { NonNegativeInt } from "@opencode-ai/core/schema"
import * as Log from "@opencode-ai/core/util/log"
import path from "path"
import { createHash } from "node:crypto"
import { registry } from "./shell-registry"

const log = Log.create({ service: "background-shell" })
const OUTPUT_LIMIT = 30_000

export const Status = Schema.Literals(["running", "completed", "error", "stopped"])
export type Status = Schema.Schema.Type<typeof Status>

export const Info = Schema.Struct({
  id: Schema.String,
  sessionID: SessionID,
  messageID: Schema.optional(MessageID),
  callID: Schema.optional(Schema.String),
  ptyID: Schema.optional(PtyID),
  command: Schema.String,
  cwd: Schema.String,
  description: Schema.optional(Schema.String),
  background: Schema.Boolean,
  observed: Schema.optional(Schema.Boolean),
  status: Status,
  exitCode: Schema.optional(NonNegativeInt),
  startedAt: Schema.Number,
  endedAt: Schema.optional(Schema.Number),
  outputTail: Schema.optional(Schema.String),
}).annotate({ identifier: "BackgroundShell" })

export type Info = Types.DeepMutable<Schema.Schema.Type<typeof Info>>

export type ObservedInput = {
  id: string
  sessionID: SessionID
  messageID?: MessageID
  callID?: string
  command: string
  cwd: string
  description?: string
  status: Status
  startedAt: number
  endedAt?: number
  outputTail?: string
}

export const CreateInput = Schema.Struct({
  sessionID: SessionID,
  messageID: Schema.optional(MessageID),
  callID: Schema.optional(Schema.String),
  command: Schema.String,
  cwd: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  background: Schema.optional(Schema.Boolean),
  env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
})

export type CreateInput = Types.DeepMutable<Schema.Schema.Type<typeof CreateInput>>

export const ListQuery = Schema.Struct({
  sessionID: Schema.optional(SessionID),
})

export const Params = Schema.Struct({
  id: Schema.String,
})

export const Event = {
  Created: BusEvent.define("background.shell.created", Schema.Struct({ info: Info })),
  Updated: BusEvent.define("background.shell.updated", Schema.Struct({ info: Info })),
  Exited: BusEvent.define("background.shell.exited", Schema.Struct({ info: Info })),
}

type Active = {
  info: Info
  cursor?: number
  done: Deferred.Deferred<{ info: Info; output?: string }>
  backgrounded: Deferred.Deferred<Info>
}

type State = {
  shells: Map<string, Active>
  shared: ReturnType<typeof registry>
  scope: Scope.Scope
  subscribed: boolean
}

export type WaitResult = {
  info?: Info
  backgrounded: boolean
  output?: string
}

export interface Interface {
  readonly list: (input?: { sessionID?: SessionID }) => Effect.Effect<Info[]>
  readonly listAllRunning: () => Effect.Effect<Info[]>
  readonly get: (id: string) => Effect.Effect<Info | undefined>
  readonly create: (input: CreateInput, options?: { shellEnvResolved?: true }) => Effect.Effect<Info>
  readonly upsertObserved: (input: ObservedInput) => Effect.Effect<Info>
  readonly setBackground: (id: string) => Effect.Effect<Info | undefined>
  readonly wait: (id: string) => Effect.Effect<WaitResult>
  readonly stop: (id: string) => Effect.Effect<Info | undefined>
  /** Full PTY output buffer while the pty session is still alive, else the stored tail. */
  readonly output: (id: string) => Effect.Effect<string | undefined>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/BackgroundShell") {}

function tail(text: string | undefined) {
  if (!text) return undefined
  if (Buffer.byteLength(text, "utf-8") <= OUTPUT_LIMIT) return text
  const buf = Buffer.from(text, "utf-8")
  let start = buf.length - OUTPUT_LIMIT
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++
  return buf.subarray(start).toString("utf-8")
}

function copy(info: Info): Info {
  return { ...info }
}

const liveWorkspaces = new Set<State>()

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const config = yield* Config.Service
    const pty = yield* Pty.Service
    const directories = yield* InstanceState.make(
      Effect.fn("BackgroundShell.state")(function* (ctx) {
        const workspaces = new Map<string, State>()
        const scope = yield* Scope.Scope
        yield* Scope.addFinalizer(
          scope,
          Effect.sync(() => {
            for (const ws of workspaces.values()) liveWorkspaces.delete(ws)
          }),
        )
        return {
          scope,
          directory: ctx.directoryKey,
          project: ctx.project.id,
          workspaces,
        }
      }),
    )
    const state = Effect.gen(function* () {
      const directory = yield* InstanceState.get(directories)
      const workspace = (yield* InstanceState.workspaceID) ?? ""
      const existing = directory.workspaces.get(workspace)
      if (existing) return existing
      const shared = registry(JSON.stringify([directory.directory, directory.project, workspace]))
      const next: State = { shells: new Map(), shared, scope: directory.scope, subscribed: false }
      directory.workspaces.set(workspace, next)
      liveWorkspaces.add(next)
      return next
    })

    const refresh = Effect.fn("BackgroundShell.refresh")(function* (active: Active) {
      const info = active.info
      if (info.status !== "running" || !info.ptyID) return info
      const snap = yield* pty
        .snapshot(info.ptyID, { limit: OUTPUT_LIMIT + 1, cursor: active.cursor })
        .pipe(Effect.option)
      if (snap._tag === "None" || active.info !== info || active.cursor === snap.value.cursor) return active.info
      active.cursor = snap.value.cursor
      const outputTail = tail(snap.value.output)
      if (outputTail === info.outputTail) return info
      const next = { ...info, outputTail }
      active.info = next
      const s = yield* state
      if (active.info === next && next.background) s.shared.save(next)
      return active.info
    })

    const publishUpdate = Effect.fn("BackgroundShell.publishUpdate")(function* (active: Active) {
      const s = yield* state
      const info = copy(active.info)
      s.shared.save(info)
      yield* bus.publish(Event.Updated, { info })
      if (info.status !== "running") yield* bus.publish(Event.Exited, { info })
    })

    const onPtyExited = Effect.fn("BackgroundShell.onPtyExited")(function* (event: {
      properties: Schema.Schema.Type<(typeof Pty.Event.Exited)["properties"]>
    }) {
      const s = yield* state
      const match = Array.from(s.shells.values()).find((item) => item.info.ptyID === event.properties.id)
      if (!match || match.info.status !== "running") return
      const next = {
        ...match.info,
        status: event.properties.exitCode === 0 ? ("completed" as const) : ("error" as const),
        exitCode: event.properties.exitCode,
        endedAt: Date.now(),
        outputTail: tail(event.properties.output),
      }
      log.info("background shell exited", {
        sessionID: next.sessionID,
        messageID: next.messageID,
        callID: next.callID,
        jobID: next.id,
        ptyID: next.ptyID,
        exitCode: next.exitCode,
      })
      match.info = next
      yield* Deferred.succeed(match.done, { info: copy(next), output: event.properties.output }).pipe(Effect.ignore)
      yield* publishUpdate(match)
    })

    const ensureSubscribed = Effect.fn("BackgroundShell.ensureSubscribed")(function* () {
      const s = yield* state
      if (s.subscribed) return
      s.subscribed = true
      yield* Scope.addFinalizer(s.scope, Effect.sync(s.shared.close))
      const stream = yield* Scope.provide(s.scope)(bus.subscribe(Pty.Event.Exited))
      yield* Stream.runForEach(stream, onPtyExited).pipe(Effect.ignore, Effect.forkIn(s.scope))
      yield* monitor(s).pipe(Effect.forkIn(s.scope))
    })

    const list: Interface["list"] = Effect.fn("BackgroundShell.list")(function* (input) {
      const s = yield* state
      const items = Array.from(s.shells.values()).filter(
        (item) => item.info.background && (!input?.sessionID || item.info.sessionID === input.sessionID),
      )
      const local = yield* Effect.forEach(items, (item) => refresh(item).pipe(Effect.map(copy)), {
        concurrency: "unbounded",
      })
      const remote = s.shared.list(input?.sessionID)
      log.debug("shell list", { sessionID: input?.sessionID, local: local.length, remote: remote.length })
      return local.concat(remote).sort((a, b) => a.startedAt - b.startedAt)
    })

    const get: Interface["get"] = Effect.fn("BackgroundShell.get")(function* (id) {
      yield* ensureSubscribed()
      const active = (yield* state).shells.get(id)
      if (!active) return
      return copy(yield* refresh(active))
    })

    const create: Interface["create"] = Effect.fn("BackgroundShell.create")(function* (input, options) {
      yield* ensureSubscribed()
      const ctx = yield* InstanceState.context
      const cfg = yield* config.get()
      const sh = Shell.acceptable(cfg.shell)
      const cwd = input.cwd
        ? path.isAbsolute(input.cwd)
          ? input.cwd
          : path.resolve(ctx.directory, input.cwd)
        : ctx.directory
      const shellID = Identifier.ascending("job")
      log.info("background shell create requested", {
        id: shellID,
        sessionID: input.sessionID,
        messageID: input.messageID,
        callID: input.callID,
        commandFingerprint: createHash("sha256").update(input.command).digest("hex").slice(0, 12),
        commandLength: input.command.length,
        commandLines: input.command.split("\n").length,
        envEntryCount: Object.keys(input.env ?? {}).length,
        background: input.background === true,
        shellEnvResolved: options?.shellEnvResolved === true,
      })
      const info = yield* pty.create(
        {
          command: sh,
          args: Shell.args(sh, input.command, cwd),
          cwd,
          title: input.description ?? input.command,
          env: input.env ? { ...input.env } : undefined,
        },
        { shellEnvResolved: options?.shellEnvResolved },
      )
      const shell: Info = {
        id: shellID,
        sessionID: input.sessionID,
        ...(input.messageID ? { messageID: input.messageID } : {}),
        ...(input.callID ? { callID: input.callID } : {}),
        ptyID: info.id,
        command: input.command,
        cwd,
        ...(input.description ? { description: input.description } : {}),
        background: input.background === true,
        status: "running",
        startedAt: Date.now(),
      }
      log.info("background shell pty prepared", {
        id: shell.id,
        ptyID: shell.ptyID,
        sessionID: shell.sessionID,
        messageID: shell.messageID,
        callID: shell.callID,
      })
      const active: Active = {
        info: shell,
        done: yield* Deferred.make<{ info: Info; output?: string }>(),
        backgrounded: yield* Deferred.make<Info>(),
      }
      const s = yield* state
      s.shells.set(shell.id, active)
      s.shared.save(shell)
      yield* bus.publish(Event.Created, { info: copy(shell) })
      return copy(shell)
    })

    const upsertObserved: Interface["upsertObserved"] = Effect.fn("BackgroundShell.upsertObserved")(function* (input) {
      yield* ensureSubscribed()
      const s = yield* state
      const existing = s.shells.get(input.id)
      const next: Info = {
        id: input.id,
        sessionID: input.sessionID,
        ...(input.messageID ? { messageID: input.messageID } : {}),
        ...(input.callID ? { callID: input.callID } : {}),
        command: input.command,
        cwd: input.cwd,
        ...(input.description ? { description: input.description } : {}),
        background: true,
        observed: true,
        status: input.status,
        startedAt: existing?.info.startedAt ?? input.startedAt,
        ...(input.endedAt !== undefined ? { endedAt: input.endedAt } : {}),
        ...(input.outputTail !== undefined ? { outputTail: tail(input.outputTail) ?? "" } : {}),
      }
      if (!existing) {
        log.info("observed background shell registered", {
          id: next.id,
          sessionID: next.sessionID,
          messageID: next.messageID,
          callID: next.callID,
          status: next.status,
        })
        const active: Active = {
          info: next,
          done: yield* Deferred.make<{ info: Info; output?: string }>(),
          backgrounded: yield* Deferred.make<Info>(),
        }
        s.shells.set(next.id, active)
        s.shared.save(next)
        yield* bus.publish(Event.Created, { info: copy(next) })
        if (next.status !== "running") yield* bus.publish(Event.Exited, { info: copy(next) })
        return copy(next)
      }
      const prev = existing.info
      const changed =
        prev.status !== next.status ||
        prev.endedAt !== next.endedAt ||
        prev.outputTail !== next.outputTail ||
        prev.command !== next.command ||
        prev.description !== next.description
      if (!changed) return copy(prev)
      const wasRunning = prev.status === "running"
      existing.info = next
      s.shared.save(next)
      yield* bus.publish(Event.Updated, { info: copy(next) })
      if (wasRunning && next.status !== "running") {
        log.info("observed background shell finished", {
          id: next.id,
          sessionID: next.sessionID,
          status: next.status,
        })
        yield* Deferred.succeed(existing.done, { info: copy(next), output: next.outputTail }).pipe(Effect.ignore)
        yield* bus.publish(Event.Exited, { info: copy(next) })
      }
      return copy(next)
    })

    const setBackground: Interface["setBackground"] = Effect.fn("BackgroundShell.setBackground")(function* (id) {
      const s = yield* state
      const active = s.shells.get(id)
      if (!active) return yield* s.shared.request(id, "background")
      if (active.info.background || active.info.status !== "running" || !active.info.ptyID) return copy(active.info)
      const snap = yield* pty.snapshot(active.info.ptyID).pipe(Effect.option)
      if (active.info.status !== "running" || active.info.background) return copy(active.info)
      const output = snap._tag === "Some" ? snap.value.output : active.info.outputTail
      active.info = {
        ...active.info,
        background: true,
        outputTail: tail(output),
      }
      yield* Deferred.succeed(active.backgrounded, copy(active.info)).pipe(Effect.ignore)
      yield* publishUpdate(active)
      return copy(active.info)
    })

    const wait: Interface["wait"] = Effect.fn("BackgroundShell.wait")(function* (id) {
      yield* ensureSubscribed()
      const active = (yield* state).shells.get(id)
      if (!active) return { backgrounded: false }
      if (active.info.background) return { info: copy(active.info), backgrounded: true }
      const done = Deferred.await(active.done).pipe(
        Effect.map((result) => ({ info: copy(result.info), backgrounded: false, output: result.output })),
      )
      if (active.info.status !== "running") return yield* done
      return yield* Effect.race(
        done,
        Deferred.await(active.backgrounded).pipe(Effect.map((info) => ({ info: copy(info), backgrounded: true }))),
      )
    })

    const output: Interface["output"] = Effect.fn("BackgroundShell.output")(function* (id) {
      yield* ensureSubscribed()
      const active = (yield* state).shells.get(id)
      if (!active) return
      if (active.info.ptyID) {
        const snap = yield* pty.snapshot(active.info.ptyID).pipe(Effect.option)
        if (snap._tag === "Some") return snap.value.output
      }
      return active.info.outputTail
    })

    const stop: Interface["stop"] = Effect.fn("BackgroundShell.stop")(function* (id) {
      const s = yield* state
      const active = s.shells.get(id)
      if (!active) return yield* s.shared.request(id, "stop")
      if (!active.info.ptyID) return
      if (active.info.status === "running") {
        const snap = yield* pty.snapshot(active.info.ptyID).pipe(Effect.option)
        const full = snap._tag === "Some" ? snap.value.output : undefined
        yield* pty.remove(active.info.ptyID).pipe(Effect.ignore)
        const next = {
          ...active.info,
          status: "stopped" as const,
          endedAt: Date.now(),
          ...(full !== undefined ? { outputTail: tail(full) ?? "" } : {}),
        }
        active.info = next
        yield* Deferred.succeed(active.done, { info: copy(next), output: full }).pipe(Effect.ignore)
        yield* publishUpdate(active)
        return copy(next)
      }
      return copy(active.info)
    })

    function monitor(s: State) {
      const tick = Effect.gen(function* () {
        const running = s.shared.sync()
        if (!running.size) return
        for (const { id, action, deadline } of s.shared.pending()) {
          if (!deadline) continue
          if (deadline > Date.now() && s.shells.has(id)) {
            log.info("handling shell request", { id, action })
            if (action === "stop") yield* stop(id)
            if (action === "background") yield* setBackground(id)
          }
          s.shared.acknowledge(id, deadline)
        }
        for (const id of running) {
          const active = s.shells.get(id)
          if (active?.info.background) yield* refresh(active)
        }
      }).pipe(Effect.catchCause(() => Effect.logWarning("background shell synchronization failed")))
      return Effect.forever(Effect.sleep(750).pipe(Effect.andThen(tick)))
    }

    const listAllRunning: Interface["listAllRunning"] = Effect.fn("BackgroundShell.listAllRunning")(function* () {
      const items: Info[] = []
      for (const s of liveWorkspaces) {
        for (const active of s.shells.values()) {
          if (active.info.background && active.info.status === "running") {
            items.push(copy(active.info))
          }
        }
      }
      return items
    })

    return Service.of({ list, listAllRunning, get, create, upsertObserved, setBackground, wait, stop, output })
  }),
)

export const defaultLayer = layer.pipe(
  Layer.provide(Bus.layer),
  Layer.provide(Config.defaultLayer),
  Layer.provide(Pty.defaultLayer),
)

export * as BackgroundShell from "./shell"
