import { Deferred, Effect, Semaphore } from "effect"
import * as Log from "@opencode-ai/core/util/log"
import type { MessageID, SessionID } from "@/session/schema"
import type { SessionChannel } from "@/session/channel-schema"

const log = Log.create({ service: "agent-backend.lifecycle" })

export function checkCancelled(signal: AbortSignal) {
  if (signal.aborted) throw Object.assign(new Error("Channel turn cancelled"), { name: "AbortError" })
}

type TurnEntry = {
  controller: AbortController
  messageID?: MessageID
  active: boolean
}

export type Queue = {
  kind: SessionChannel["kind"]
  gate: Semaphore.Semaphore
  turns: Set<TurnEntry>
  drained: Deferred.Deferred<void>
  busy: boolean
  activeUserMessageID?: MessageID
  activeAssistantMessageID?: MessageID
  phase?: "starting"
}

export type TurnOptions = {
  messageID?: MessageID
  onEnqueued?: (queue: Queue) => Effect.Effect<void>
}

/** One registry per location. Reservations cover startup, execution and shutdown. */
export class ChannelLifecycle {
  private readonly queues = new Map<string, Queue>()
  private readonly slots = new Map<string, object>()
  private readonly closing = new Set<string>()
  private readonly admitting = new Map<string, Set<AbortController>>()
  private closed = false

  active(id: string) {
    return this.queues.has(id)
  }

  queue(id: string) {
    return this.queues.get(id)
  }

  queuedMessageIDs(id: string): MessageID[] {
    const queue = this.queues.get(id)
    if (!queue) return []
    const result: MessageID[] = []
    for (const turn of queue.turns) {
      if (!turn.active && turn.messageID) result.push(turn.messageID)
    }
    return result
  }

  hasQueued(id: string) {
    const queue = this.queues.get(id)
    if (!queue) return false
    for (const turn of queue.turns) {
      if (!turn.active) return true
    }
    return false
  }

  check(id: string) {
    if (this.closed || this.closing.has(id)) throw new Error("Channel is being disposed")
  }

  reserve(id: string, owner: object, max: number, evict: () => Effect.Effect<boolean>) {
    return Effect.gen({ self: this }, function* () {
      // The check and insertion never yield. A retiring process keeps its slot
      // until stop completes, without holding a lock over unrelated startups.
      for (;;) {
        this.check(id)
        if (this.slots.has(id)) throw new Error("Channel process is still in use")
        if (this.slots.size < max) break
        if (!(yield* evict())) throw new Error("External agent process limit reached")
      }
      this.slots.set(id, owner)
      log.info("reserved", { sessionID: id, count: this.slots.size, max })
    })
  }

  release(id: string, owner: object) {
    if (this.slots.get(id) !== owner) return
    if (this.slots.delete(id)) log.info("released", { sessionID: id, count: this.slots.size })
  }

  admit<A>(id: SessionID, work: (controller: AbortController) => Effect.Effect<A>) {
    return Effect.acquireUseRelease(
      Effect.sync(() => {
        this.check(id)
        const controller = new AbortController()
        const pending = this.admitting.get(id) ?? new Set<AbortController>()
        pending.add(controller)
        this.admitting.set(id, pending)
        return controller
      }),
      work,
      controller => Effect.sync(() => {
        const pending = this.admitting.get(id)
        pending?.delete(controller)
        if (!pending?.size) this.admitting.delete(id)
      }),
    )
  }

  turn<A>(
    id: SessionID,
    kind: Queue["kind"],
    run: (controller: AbortController, queue: Queue) => Effect.Effect<A>,
    idle: Effect.Effect<void>,
    controller = new AbortController(),
    options?: TurnOptions,
  ) {
    return Effect.acquireUseRelease(
      Effect.gen({ self: this }, function* () {
        this.check(id)
        checkCancelled(controller.signal)
        const current = this.queues.get(id)
        if (current && (kind === "cli" || current.kind !== kind)) throw new Error("CLI session is busy")
        const queue: Queue = current ?? {
          kind,
          gate: Semaphore.makeUnsafe(1),
          turns: new Set(),
          drained: Deferred.makeUnsafe(),
          busy: false,
        }
        const entry: TurnEntry = { controller, messageID: options?.messageID, active: false }
        queue.turns.add(entry)
        this.queues.set(id, queue)
        const queued = queue.turns.size > 1
        log.info("queued", { sessionID: id, kind, count: queue.turns.size, messageID: options?.messageID, waiting: queued })
        if (queued && options?.onEnqueued) {
          yield* options.onEnqueued(queue)
        }
        return { queue, entry, controller }
      }),
      ({ queue, entry, controller }) =>
        queue.gate.withPermit(
          Effect.suspend(() => {
            checkCancelled(controller.signal)
            entry.active = true
            if (entry.messageID) {
              queue.activeUserMessageID = entry.messageID
              queue.activeAssistantMessageID = undefined
            }
            return run(controller, queue)
          }),
        ),
      ({ queue, entry, controller }) =>
        Effect.gen({ self: this }, function* () {
          controller.abort()
          queue.turns.delete(entry)
          if (entry.active && (!entry.messageID || queue.activeUserMessageID === entry.messageID)) {
            queue.activeUserMessageID = undefined
            queue.activeAssistantMessageID = undefined
            queue.phase = undefined
          }
          if (queue.turns.size) return
          if (kind === "cli") this.release(id, controller)
          yield* queue.gate.withPermit(
            Effect.suspend(() => {
              if (queue.turns.size || this.queues.get(id) !== queue) return Effect.void
              return (queue.busy ? idle : Effect.void).pipe(
                Effect.ensuring(
                  Effect.suspend(() => {
                    queue.busy = false
                    if (queue.turns.size) return Effect.void
                    this.queues.delete(id)
                    log.info("drained", { sessionID: id, kind })
                    return Deferred.succeed(queue.drained, undefined)
                  }),
                ),
              )
            }),
          )
        }),
    )
  }

  cancelQueued(id: string, messageID: MessageID) {
    const queue = this.queues.get(id)
    if (!queue) return false
    for (const entry of queue.turns) {
      if (entry.active || entry.messageID !== messageID) continue
      entry.controller.abort()
      queue.turns.delete(entry)
      log.info("cancel queued", { sessionID: id, messageID, remaining: this.queuedMessageIDs(id).length })
      return true
    }
    return false
  }

  cancelActive(id: string) {
    const queue = this.queues.get(id)
    if (!queue) return false
    for (const entry of queue.turns) {
      if (!entry.active) continue
      entry.controller.abort()
      log.info("cancel active", { sessionID: id, messageID: entry.messageID, queued: this.queuedMessageIDs(id).length })
      return true
    }
    return false
  }

  cancel(id: string) {
    const queue = this.queues.get(id)
    const turns = new Set<AbortController>([
      ...(this.admitting.get(id) ?? []),
      ...[...(queue?.turns ?? [])].map((entry) => entry.controller),
    ])
    log.info("cancel", { sessionID: id, count: turns.size })
    // Aborting the holder can synchronously unblock waiters. Cancel those first.
    for (const turn of [...turns].reverse()) turn.abort()
  }

  close(id: string) {
    this.closing.add(id)
    this.cancel(id)
    const queue = this.queues.get(id)
    return queue ? Deferred.await(queue.drained) : Effect.void
  }

  reopen(id: string) {
    this.closing.delete(id)
  }

  shutdown() {
    this.closed = true
    for (const id of this.admitting.keys()) this.cancel(id)
    return Effect.all([...this.queues.keys()].map(id => this.close(id)), { discard: true })
  }
}
