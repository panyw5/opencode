import { batch, createEffect, createMemo, onCleanup } from "solid-js"
import { createStore, produce } from "solid-js/store"
import { Binary } from "@opencode-ai/core/util/binary"
import { Path } from "@opencode-ai/core/util/path"
import { createSimpleContext } from "@opencode-ai/ui/context"
import {
  clearSessionPrefetch,
  getSessionPrefetch,
  getSessionPrefetchPromise,
  markSessionHot,
} from "./global-sync/session-prefetch"
import { markSessionProfile } from "@/utils/session-profile"
import { useGlobalSync } from "./global-sync"
import { useSDK } from "./sdk"
import type { Message, Part, Session } from "@opencode-ai/sdk/v2/client"
import type { SessionHistoryMeta } from "./global-sync/types"
import { SESSION_CACHE_LIMIT, dropSessionCaches, pickSessionCacheEvictions } from "./global-sync/session-cache"
import { pendingSessionSubmissions } from "@/components/prompt-input/pending-session"
import { createSessionUserMessageIndex } from "./global-sync/session-user-message-index"
import { createFreshRequestQueue } from "@/utils/fresh-request-queue"

function runInflight(
  map: Map<string, Promise<void>>,
  key: string,
  task: () => Promise<void>,
  refresh?: {
    queue: ReturnType<typeof createFreshRequestQueue<void>>
    current(): boolean
  },
): Promise<void> {
  const pending = map.get(key)
  if (pending) {
    if (refresh)
      return refresh.queue.enqueue(
        key,
        pending,
        () => (refresh.current() ? runInflight(map, key, task) : Promise.resolve()),
        () => undefined,
      )
    console.debug(`[sync] inflight-dedupe key=${key}`)
    return pending
  }
  const promise = task().finally(() => {
    if (map.get(key) === promise) map.delete(key)
  })
  map.set(key, promise)
  return promise
}

export function shown(input: { cached: number; show?: number; page: number }) {
  if (input.cached <= 0) return 0
  const value = input.show === undefined ? Math.min(input.cached, input.page) : input.show
  return Math.max(0, Math.min(input.cached, value))
}

export function reveal(input: { cached: number; show?: number; step: number; page: number }) {
  return Math.min(input.cached, shown(input) + input.step)
}

export const { use: useSync, provider: SyncProvider } = createSimpleContext({
  name: "Sync",
  init: () => {
    const globalSync = useGlobalSync()
    const sdk = useSDK()
    const identity = (directory: string) => String(Path.identity(directory, sdk.pathContext))
    const keyFor = (directory: string, id: string) => `${identity(directory)}\n${id}`

    type Child = ReturnType<(typeof globalSync)["child"]>
    type Setter = Child[1]

    const current = createMemo(() => {
      // Rebind the current directory store whenever GlobalSync hot-resets for a server switch.
      globalSync.version
      return globalSync.child(sdk.directory, { bootstrap: false })
    })
    const target = (directory?: string) => {
      if (!directory || directory === sdk.directory) return current()
      globalSync.version
      return globalSync.child(directory, { bootstrap: false })
    }
    globalSync.project.warm(sdk.directory)
    const absolute = (path: string) => (current()[0].path.directory + "/" + path).replace("//", "/")
    const initialMessagePageSize = 80
    // Keep history pages modest: large steps + a failed top pin used to dump the whole session at once.
    const historyMessagePageSize = 40
    const inflight = new Map<string, Promise<void>>()
    const syncRefreshes = createFreshRequestQueue<void>()
    onCleanup(() => syncRefreshes.clearAll())
    const maxDirs = 30
    // The map key is an identity key, while the entry retains a logical path
    // for all SDK/global-sync/IO calls. Never use the identity key as a path.
    const seen = new Map<string, { directory: string; sessions: Set<string> }>()
    const [meta, setMeta] = createStore({
      show: {} as Record<string, number | undefined>,
      cursor: {} as Record<string, string | undefined>,
      complete: {} as Record<string, boolean>,
    })
    const userMessageIndex = createSessionUserMessageIndex({
      key: keyFor,
      version: () => globalSync.version,
      current: (directory) => sdk.directory === directory,
      load: (directory, sessionID) => {
        const pending = globalSync.session.overview.current(directory, sessionID)
        if (pending) return pending.then((overview) => ({ data: overview.userMessageIndex }))
        return sdk.client.session.userMessageIndex({ sessionID, directory })
      },
    })
    onCleanup(() => userMessageIndex.clearAll("provider-dispose"))
    let syncVersion = globalSync.version
    createEffect(() => {
      const next = globalSync.version
      if (next === syncVersion) return
      syncVersion = next
      inflight.clear()
      syncRefreshes.clearAll()
      seen.clear()
      setMeta({ show: {}, cursor: {}, complete: {} })
      userMessageIndex.clearAll("backend-reset")
    })
    createEffect(() => {
      const directory = sdk.directory
      const prefix = `${identity(directory)}\n`
      const histories = Object.entries(current()[0].session_history ?? {}).map(([id, history]) => ({
        key: keyFor(directory, id),
        cursor: history.cursor,
        complete: history.complete,
        show: history.show,
      }))
      const keep = new Set(histories.map((history) => history.key))
      setMeta(
        produce((draft) => {
          for (const field of ["show", "cursor", "complete"] as const) {
            for (const key of Object.keys(draft[field]))
              if (key.startsWith(prefix) && !keep.has(key)) delete draft[field][key]
          }
          for (const history of histories) {
            draft.cursor[history.key] = history.cursor
            draft.complete[history.key] = history.complete
            draft.show[history.key] = history.show
          }
        }),
      )
    })
    const unsubscribeMessageRemoved = sdk.event.on("message.removed", (event) => {
      const props = event.properties
      userMessageIndex.remove(sdk.directory, props.sessionID, props.messageID)
    })
    onCleanup(unsubscribeMessageRemoved)
    onCleanup(
      sdk.event.on("session.deleted", (event) => {
        userMessageIndex.clear(sdk.directory, [event.properties.info.id])
      }),
    )
    onCleanup(
      sdk.event.on("session.updated", (event) => {
        if (event.properties.info.time.archived) userMessageIndex.clear(sdk.directory, [event.properties.info.id])
      }),
    )

    const getSession = (sessionID: string) => {
      return globalSync.session.info.get(sdk.directory, sessionID)
    }

    const setSession = (setStore: Setter, info: Session) => {
      setStore(
        "session",
        produce((draft: Session[]) => {
          const match = Binary.search(draft, info.id, (s) => s.id)
          if (match.found) {
            draft[match.index] = info
            return
          }
          draft.splice(match.index, 0, info)
        }),
      )
    }

    const seenFor = (directory: string) => {
      const directoryKey = identity(directory)
      const existing = seen.get(directoryKey)
      if (existing) {
        // Keep the freshest logical spelling for subsequent cache operations.
        existing.directory = directory
        seen.delete(directoryKey)
        seen.set(directoryKey, existing)
        return existing.sessions
      }
      const created = { directory, sessions: new Set<string>() }
      seen.set(directoryKey, created)
      while (seen.size > maxDirs) {
        // Keep bookkeeping for directories with mounted timelines so that
        // their sessions can still be evicted normally after unmount.
        const candidate = [...seen].find(
          ([key, entry]) => key !== directoryKey && !globalSync.session.protectedCaches(entry.directory),
        )
        if (!candidate) break
        const [first, staleEntry] = candidate
        const stale = [...staleEntry.sessions]
        seen.delete(first)
        if (!globalSync.loaded(staleEntry.directory)) {
          clearMeta(staleEntry.directory, stale)
          continue
        }
        const [, setStore] = globalSync.child(staleEntry.directory, { bootstrap: false })
        evict(staleEntry.directory, setStore, stale)
      }
      return created.sessions
    }

    const clearMeta = (directory: string, sessionIDs: string[]) => {
      if (sessionIDs.length === 0) return
      setMeta(
        produce((draft) => {
          for (const sessionID of sessionIDs) {
            const key = keyFor(directory, sessionID)
            syncRefreshes.clear(key)
            inflight.delete(key)
            delete draft.show[key]
            delete draft.cursor[key]
            delete draft.complete[key]
          }
        }),
      )
      userMessageIndex.clear(directory, sessionIDs)
    }

    const evict = (directory: string, setStore: Setter, sessionIDs: string[]) => {
      if (sessionIDs.length === 0) return
      clearSessionPrefetch(directory, sessionIDs)
      globalSync.session.clear(directory, sessionIDs)
      setStore(
        produce((draft) => {
          dropSessionCaches(draft, sessionIDs)
        }),
      )
      clearMeta(directory, sessionIDs)
    }

    const touch = (directory: string, setStore: Setter, sessionID: string) => {
      const stale = pickSessionCacheEvictions({
        seen: seenFor(directory),
        keep: sessionID,
        limit: SESSION_CACHE_LIMIT,
        preserve: globalSync.session.protectedCaches(directory),
      })
      evict(directory, setStore, stale)
    }

    const count = (directory: string, sessionID: string) => {
      return globalSync.session.messages.get(directory, sessionID)?.length ?? 0
    }

    const view = (directory: string, sessionID: string) => {
      return shown({
        cached: count(directory, sessionID),
        show: meta.show[keyFor(directory, sessionID)],
        page: initialMessagePageSize,
      })
    }

    const loadMessages = async (input: {
      directory: string
      sessionID: string
      limit: number
      before?: string
      mode?: "replace" | "prepend"
      authoritative?: boolean
    }) => {
      const key = keyFor(input.directory, input.sessionID)
      console.debug(
        `[sync] messages load-start directory=${input.directory} sid=${input.sessionID} identity=${identity(input.directory)} mode=${input.mode ?? "replace"} limit=${String(input.limit)} before=${input.before ?? "none"} cached=${String(count(input.directory, input.sessionID))}`,
      )
      const result = await globalSync.session.messages.load(input)
      if (!result.committed) {
        console.debug(
          `[sync] messages load-end directory=${input.directory} sid=${input.sessionID} identity=${identity(input.directory)} mode=${input.mode ?? "replace"} committed=false`,
        )
        return false
      }
      const previousShow = meta.show[key]
      const nextShow = previousShow !== undefined && previousShow > result.count ? result.count : previousShow
      batch(() => {
        if (nextShow !== previousShow) setMeta("show", key, nextShow)
        setMeta("cursor", key, result.cursor)
        setMeta("complete", key, result.complete)
      })
      globalSync.session.messages.setShow(input.directory, input.sessionID, nextShow)
      markSessionProfile(input.sessionID, "store-commit", `count=${String(result.count)}`)
      console.debug(
        `[sync] messages load-end directory=${input.directory} sid=${input.sessionID} identity=${identity(input.directory)} mode=${input.mode ?? "replace"} committed=true count=${String(result.count)} show=${String(meta.show[key] ?? "none")}`,
      )
      return true
    }

    return {
      get data() {
        return current()[0]
      },
      get set(): Setter {
        return current()[1]
      },
      get status() {
        return current()[0].status
      },
      get ready() {
        return current()[0].status !== "loading"
      },
      get project() {
        const store = current()[0]
        const id = store.project
        if (!id) return undefined
        const projects = globalSync.data.project
        const match = Binary.search(projects, id, (p) => p.id)
        if (match.found) return projects[match.index]
        for (const [, list] of Object.entries(globalSync.data.projectByDomain)) {
          if (!list || list === projects) continue
          const cross = Binary.search(list, id, (p) => p.id)
          if (cross.found) return list[cross.index]
        }
        return undefined
      },
      session: {
        get: getSession,
        /** Register the returned release function with the timeline slot's onCleanup. */
        retainMessages(sessionID: string) {
          return globalSync.session.retainMessages(sdk.directory, sessionID)
        },
        revert: {
          pending(sessionID: string) {
            return globalSync.session.history.pending(sdk.directory, sessionID)
          },
          operation(sessionID: string) {
            return globalSync.session.history.operation(sdk.directory, sessionID)
          },
          async change(input: { sessionID: string; messageID?: string }) {
            const directory = sdk.directory
            try {
              return await globalSync.session.history.change(directory, input)
            } finally {
              userMessageIndex.clear(directory, [input.sessionID])
              if (sdk.directory === directory) {
                void userMessageIndex.ensure(directory, input.sessionID).catch((error) => {
                  console.warn(
                    `[session-history] sid=${input.sessionID} stage=index-refresh-failed error=${String(error)}`,
                  )
                })
              }
            }
          },
        },
        status: {
          get(sessionID: string) {
            return globalSync.session.status.get(sdk.directory, sessionID)
          },
          all() {
            return globalSync.session.status.all(sdk.directory)
          },
        },
        created(input: { directory?: string; info: Session }) {
          const directory = input.directory ?? sdk.directory
          const [, setStore] = target(input.directory)
          const key = keyFor(directory, input.info.id)
          touch(directory, setStore, input.info.id)
          batch(() => {
            setSession(setStore, input.info)
            setStore("message", input.info.id, (messages: Message[] | undefined) => messages ?? [])
            setMeta("cursor", key, undefined)
            setMeta("complete", key, false)
          })
        },
        optimistic: {
          add(input: { directory?: string; sessionID: string; message: Message; parts: Part[] }) {
            const directory = input.directory ?? sdk.directory
            globalSync.session.messages.optimistic.add(directory, input)
          },
          complete(input: { directory?: string; sessionID: string; messageID: string }) {
            const directory = input.directory ?? sdk.directory
            globalSync.session.messages.optimistic.complete(directory, input)
          },
          remove(input: { directory?: string; sessionID: string; messageID: string }) {
            const directory = input.directory ?? sdk.directory
            globalSync.session.messages.optimistic.remove(directory, input)
          },
        },
        addOptimisticMessage(input: {
          sessionID: string
          messageID: string
          parts: Part[]
          agent: string
          model: { providerID: string; modelID: string }
          variant?: string
        }) {
          const message: Message = {
            id: input.messageID,
            sessionID: input.sessionID,
            role: "user",
            time: { created: Date.now() },
            agent: input.agent,
            model: { ...input.model, variant: input.variant },
          }
          globalSync.session.messages.optimistic.add(sdk.directory, {
            sessionID: input.sessionID,
            message,
            parts: input.parts,
          })
        },
        async sync(sessionID: string, opts?: { force?: boolean }) {
          const directory = sdk.directory
          const version = globalSync.version
          markSessionHot(directory, sessionID)
          const [store, setStore] = globalSync.child(directory)
          const key = keyFor(directory, sessionID)
          markSessionProfile(sessionID, "sync-enter", `force=${String(!!opts?.force)}`)

          touch(directory, setStore, sessionID)

          const shared = store.session_history?.[sessionID]
          const seeded = getSessionPrefetch(directory, sessionID)
          console.debug(
            `[sync] sync-enter directory=${directory} sid=${sessionID} force=${String(!!opts?.force)} messages=${String(store.message[sessionID]?.length ?? 0)} metaComplete=${String(meta.complete[key] ?? "none")} metaShow=${String(meta.show[key] ?? "none")} shared=${shared ? `${String(shared.complete)}:${String(shared.show ?? "none")}` : "none"} prefetch=${seeded ? `${String(seeded.count)}:${String(seeded.complete)}:${String(seeded.at)}` : "none"}`,
          )
          if (shared && store.message[sessionID] !== undefined && meta.complete[key] === undefined) {
            batch(() => {
              setMeta("cursor", key, shared.cursor)
              setMeta("complete", key, shared.complete)
              setMeta("show", key, shared.show)
            })
          } else if (seeded && store.message[sessionID] !== undefined && meta.complete[key] === undefined) {
            batch(() => {
              setMeta("cursor", key, seeded.cursor)
              setMeta("complete", key, seeded.complete)
            })
            setStore("session_history", sessionID, {
              cursor: seeded.cursor,
              complete: seeded.complete,
              show: seeded.count,
              at: seeded.at,
            } satisfies SessionHistoryMeta)
          } else if (store.message[sessionID] !== undefined && meta.complete[key] === undefined) {
            // The directory provider can be recreated after prefetch metadata is
            // intentionally cleared. Keep the existing message cache visible while
            // the new provider rebuilds its cursor.
            setMeta("show", key, store.message[sessionID]?.length ?? 0)
            console.debug(
              `[sync] sync-cache-seed directory=${directory} sid=${sessionID} show=${String(store.message[sessionID]?.length ?? 0)} reason=message-cache-without-meta`,
            )
          }

          return runInflight(
            inflight,
            key,
            async () => {
              const pending = getSessionPrefetchPromise(directory, sessionID)
              if (pending) {
                markSessionProfile(sessionID, "prefetch-wait-start")
                // Prefetch is an optimization — if it fails or hangs, fall through
                // to a direct fetch instead of blocking the session view forever.
                await Promise.race([pending, new Promise((r) => setTimeout(r, 5000))]).catch(() => {})
                markSessionProfile(sessionID, "prefetch-wait-end")
                const seeded = getSessionPrefetch(directory, sessionID)
                if (seeded && store.message[sessionID] !== undefined && meta.complete[key] === undefined) {
                  batch(() => {
                    setMeta("cursor", key, seeded.cursor)
                    setMeta("complete", key, seeded.complete)
                  })
                }
              }

              const hasSession = Binary.search(store.session, sessionID, (s) => s.id).found
              const cached = store.message[sessionID] !== undefined && meta.complete[key] !== undefined
              const currentLength = store.message[sessionID]?.length ?? 0
              const currentShow = view(directory, sessionID)
              if (cached && hasSession && !opts?.force) {
                markSessionProfile(sessionID, "sync-cache-hit")
                console.debug(
                  `[sync] messages cache-hit directory=${directory} sid=${sessionID} identity=${identity(directory)} count=${String(currentLength)}`,
                )
                return
              }

              console.debug(
                `[sync] messages cache-miss directory=${directory} sid=${sessionID} identity=${identity(directory)} force=${String(!!opts?.force)} hasSession=${String(hasSession)} cached=${String(cached)}`,
              )

              const limit = Math.max(view(directory, sessionID), initialMessagePageSize)
              console.debug(
                `[sync] sync-fetch directory=${directory} sid=${sessionID} force=${String(!!opts?.force)} hasSession=${String(hasSession)} cached=${String(cached)} current=${String(currentLength)} view=${String(currentShow)} limit=${String(limit)}`,
              )
              // Kick the aggregated overview before info.ensure so session.get,
              // todo and user-message-index attach to the same request.
              if (
                !(cached && !opts?.force) &&
                limit === initialMessagePageSize &&
                !pendingSessionSubmissions.provisional(sdk.url, directory, sessionID)
              ) {
                void globalSync.session.overview.load(directory, sessionID, { fresh: !!opts?.force }).catch(() => {})
              }
              const sessionReq =
                hasSession && !opts?.force
                  ? Promise.resolve()
                  : opts?.force
                    ? globalSync.session.info.refresh(directory, sessionID)
                    : globalSync.session.info.ensure(directory, sessionID)

              const messagesReq =
                cached && !opts?.force
                  ? Promise.resolve()
                  : loadMessages({
                      directory,
                      sessionID,
                      limit,
                      mode: opts?.force ? "replace" : store.message[sessionID] !== undefined ? "prepend" : "replace",
                      authoritative: opts?.force,
                    })

              await Promise.all([sessionReq, messagesReq]).catch((error) => {
                markSessionProfile(
                  sessionID,
                  "sync-error",
                  `force=${String(!!opts?.force)} error=${error instanceof Error ? error.name : "unknown"}`,
                )
                throw error
              })
              console.debug(
                `[sync] sync-end directory=${directory} sid=${sessionID} force=${String(!!opts?.force)} messages=${String(store.message[sessionID]?.length ?? 0)} complete=${String(meta.complete[key] ?? "none")} cursor=${String(!!meta.cursor[key])}`,
              )
              markSessionProfile(sessionID, "sync-end", `force=${String(!!opts?.force)}`)
            },
            opts?.force
              ? { queue: syncRefreshes, current: () => globalSync.version === version && sdk.directory === directory }
              : undefined,
          )
        },
        async diff(sessionID: string, opts?: { force?: boolean }) {
          const directory = sdk.directory
          const [, setStore] = globalSync.child(directory)
          touch(directory, setStore, sessionID)
          return opts?.force
            ? globalSync.session.diff.refresh(directory, sessionID)
            : globalSync.session.diff.ensure(directory, sessionID)
        },
        async todo(sessionID: string, opts?: { force?: boolean }) {
          const directory = sdk.directory
          const [, setStore] = globalSync.child(directory)
          touch(directory, setStore, sessionID)
          return opts?.force
            ? globalSync.session.todo.refresh(directory, sessionID)
            : globalSync.session.todo.ensure(directory, sessionID)
        },
        history: {
          more(sessionID: string) {
            const store = current()[0]
            const key = keyFor(sdk.directory, sessionID)
            const cached = store.message[sessionID]?.length ?? 0
            if (cached === 0) return false
            if (view(sdk.directory, sessionID) < cached) return true
            if (meta.complete[key]) return false
            return !!meta.cursor[key]
          },
          limit(sessionID: string) {
            const cached = count(sdk.directory, sessionID)
            if (cached === 0) return undefined
            return view(sdk.directory, sessionID)
          },
          loading(sessionID: string) {
            return globalSync.session.messages.loading(sdk.directory, sessionID)
          },
          async loadMore(sessionID: string, count?: number) {
            const directory = sdk.directory
            const [, setStore] = globalSync.child(directory)
            touch(directory, setStore, sessionID)
            const key = keyFor(directory, sessionID)
            const step = count ?? historyMessagePageSize
            const complete = meta.complete[key] ?? false
            const cursor = meta.cursor[key]
            if (globalSync.session.messages.loading(directory, sessionID)) {
              console.debug(`[sync] history skip-loading directory=${directory} sid=${sessionID}`)
              return
            }
            const cached = current()[0].message[sessionID]?.length ?? 0
            const show = view(directory, sessionID)

            console.debug(
              `[sync] history load-start directory=${directory} sid=${sessionID} step=${String(step)} cached=${String(cached)} show=${String(show)} complete=${String(complete)} cursor=${String(!!cursor)}`,
            )

            if (show < cached) {
              const nextShow = reveal({ cached, show: meta.show[key], step, page: initialMessagePageSize })
              setMeta("show", key, nextShow)
              globalSync.session.messages.setShow(directory, sessionID, nextShow)
              console.debug(
                `[sync] history reveal-only directory=${directory} sid=${sessionID} from=${String(show)} to=${String(nextShow)} cached=${String(cached)}`,
              )
              return
            }

            if (complete) {
              console.debug(`[sync] history skip-complete directory=${directory} sid=${sessionID}`)
              return
            }
            if (!cursor) {
              console.debug(`[sync] history skip-no-cursor directory=${directory} sid=${sessionID}`)
              return
            }

            const committed = await loadMessages({
              directory,
              sessionID,
              limit: step,
              before: cursor,
              mode: "prepend",
            })
            if (!committed) {
              console.debug(
                `[sync] history page-discarded directory=${directory} sid=${sessionID} reason=stale-generation`,
              )
              return
            }
            const nextShow = reveal({
              cached: current()[0].message[sessionID]?.length ?? 0,
              show,
              step,
              page: initialMessagePageSize,
            })
            setMeta("show", key, nextShow)
            globalSync.session.messages.setShow(directory, sessionID, nextShow)
            console.debug(
              `[sync] history load-end directory=${directory} sid=${sessionID} cached=${String(current()[0].message[sessionID]?.length ?? 0)} show=${String(view(directory, sessionID))} complete=${String(meta.complete[key] ?? false)} cursor=${String(!!meta.cursor[key])}`,
            )
          },
        },
        userMessageIndex: {
          get(sessionID: string) {
            return userMessageIndex.get(sdk.directory, sessionID)
          },
          loading(sessionID: string) {
            return userMessageIndex.loading(sdk.directory, sessionID)
          },
          failed(sessionID: string) {
            return userMessageIndex.failed(sdk.directory, sessionID)
          },
          ensure(sessionID: string, opts?: { force?: boolean }) {
            return userMessageIndex.ensure(sdk.directory, sessionID, opts)
          },
        },
        evict(sessionID: string, directory = sdk.directory) {
          const [, setStore] = globalSync.child(directory)
          seenFor(directory).delete(sessionID)
          evict(directory, setStore, [sessionID])
        },
        discardProvisional(sessionID: string, directory: string) {
          const [store, setStore] = target(directory)
          const match = Binary.search(store.session, sessionID, (session) => session.id)
          if (!match.found || store.session[match.index].version !== "") return false
          batch(() => {
            seenFor(directory).delete(sessionID)
            evict(directory, setStore, [sessionID])
            setStore("session", (sessions) => sessions.filter((session) => session.id !== sessionID))
          })
          return true
        },
        fetch: async (count = 10) => {
          const directory = sdk.directory
          const [, setStore] = globalSync.child(directory)
          setStore("limit", (x) => x + count)
          await globalSync.project.loadSessions(directory, { force: true })
        },
        more: createMemo(() => current()[0].session.length >= current()[0].limit),
        archive: async (sessionID: string) => {
          const directory = sdk.directory
          const client = sdk.client
          const [store, setStore] = globalSync.child(directory)
          const info = store.session.find((session) => session.id === sessionID)
          await client.session.update({ sessionID, time: { archived: Date.now() } })
          seenFor(directory).delete(sessionID)
          evict(directory, setStore, [sessionID])
          setStore(
            produce((draft) => {
              const match = Binary.search(draft.session, sessionID, (s) => s.id)
              if (!match.found) return
              draft.session.splice(match.index, 1)
              if (!info?.parentID) draft.sessionTotal = Math.max(0, draft.sessionTotal - 1)
            }),
          )
        },
      },
      absolute,
      get directory() {
        return current()[0].path.directory
      },
    }
  },
})
