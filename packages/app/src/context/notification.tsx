import { createStore, reconcile } from "solid-js/store"
import { batch, createEffect, createMemo, onCleanup } from "solid-js"
import { useParams } from "@solidjs/router"
import { showToast } from "@opencode-ai/ui/toast"
import { createSimpleContext } from "@opencode-ai/ui/context"
import { useGlobalSDK } from "./global-sdk"
import { useGlobalSync } from "./global-sync"
import { usePlatform } from "@/context/platform"
import { useLanguage } from "@/context/language"
import { useSettings } from "@/context/settings"
import { Binary } from "@opencode-ai/core/util/binary"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { decode64 } from "@/utils/base64"
import { EventSessionError } from "@opencode-ai/sdk/v2"
import { Persist, persisted } from "@/utils/persist"
import { playSoundById } from "@/utils/sound"
import { formatServerError } from "@/utils/server-errors"
import {
  collectIssueIDs,
  markCurrentNotifications,
  planIssueRestore,
  shouldNotifySuccessfulTurn,
  shouldNotifyTurnComplete,
  type Notification,
} from "./notification-state"
import {
  BELL_TOAST_TTL_MS,
  bellToastID,
  expireBellToasts,
  pushBellToast,
  removeBellToast,
  type BellToast,
} from "./notification-bell-state"
import { useServer } from "./server"
import { domainFromDirectory, mainDomain, type DomainId } from "@/pages/layout/extra-agents"

type NotificationIndexPerDomain = {
  session: {
    all: Record<string, Notification[]>
    unseen: Record<string, Notification[]>
    unseenCount: Record<string, number>
    unseenHasError: Record<string, boolean>
  }
  project: {
    all: Record<string, Notification[]>
    unseen: Record<string, Notification[]>
    unseenCount: Record<string, number>
    unseenHasError: Record<string, boolean>
  }
}

type NotificationIndex = {
  byDomain: Partial<Record<DomainId, NotificationIndexPerDomain>>
}

const MAX_NOTIFICATIONS = 500
const NOTIFICATION_TTL_MS = 1000 * 60 * 60 * 24 * 30
const ERROR_SOUND_LOG = "opencode.error-sound.dat"
const ERROR_SOUND_KEY = "error-sound.v1"
const ERROR_SOUND_MAX = 200
const QUICK_ASSISTANT_DIR = "quick-assistant"

type ErrorSoundLog = {
  time: number
  directory: string
  sessionID?: string
  sessionTitle?: string
  sound?: string
  error?: unknown
}

function notificationDebugValue(notification: Notification) {
  return `${notification.type}:${notification.session ?? "none"}:${notification.directory ?? "none"}:viewed=${notification.viewed ? 1 : 0}`
}

function pruneNotifications(list: Notification[]) {
  const cutoff = Date.now() - NOTIFICATION_TTL_MS
  const pruned = list.filter((n) => n.time >= cutoff)
  if (pruned.length <= MAX_NOTIFICATIONS) return pruned
  return pruned.slice(pruned.length - MAX_NOTIFICATIONS)
}

function errorText(error: EventSessionError["properties"]["error"]) {
  if (!error) return
  if (typeof error === "string") return error
  if (typeof error !== "object") return String(error)
  const data = "data" in error ? error.data : undefined
  if (data && typeof data === "object" && "message" in data && typeof data.message === "string") return data.message
  if ("name" in error && typeof error.name === "string") return error.name
  return JSON.stringify(error)
}

function joinPath(root: string, child: string) {
  const slash = /^[A-Za-z]:\\|\\\\/.test(root) || root.includes("\\") ? "\\" : "/"
  return root.replace(/[\\/]+$/, "") + slash + child
}

function normalizePath(value: string) {
  return value.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()
}

async function logErrorSound(
  platform: ReturnType<typeof usePlatform>,
  input: {
    directory: string
    sessionID?: string
    sessionTitle?: string
    sound?: string
    error?: EventSessionError["properties"]["error"]
  },
) {
  const storage = platform.storage?.(ERROR_SOUND_LOG)
  if (!storage) return
  const prev = await Promise.resolve(storage.getItem(ERROR_SOUND_KEY)).catch(() => null)
  const list = (() => {
    if (!prev) return [] as ErrorSoundLog[]
    try {
      const data = JSON.parse(prev) as unknown
      return Array.isArray(data) ? (data as ErrorSoundLog[]) : []
    } catch {
      return [] as ErrorSoundLog[]
    }
  })()
  const item = {
    time: Date.now(),
    directory: input.directory,
    sessionID: input.sessionID,
    sessionTitle: input.sessionTitle,
    sound: input.sound,
    error: {
      raw: input.error,
      text: errorText(input.error),
    },
  } satisfies ErrorSoundLog
  const next = [...list.slice(-(ERROR_SOUND_MAX - 1)), item]
  console.error("error sound", item)
  await Promise.resolve(storage.setItem(ERROR_SOUND_KEY, JSON.stringify(next))).catch(() => undefined)
}

function createNotificationIndexPerDomain(): NotificationIndexPerDomain {
  return {
    session: {
      all: {},
      unseen: {},
      unseenCount: {},
      unseenHasError: {},
    },
    project: {
      all: {},
      unseen: {},
      unseenCount: {},
      unseenHasError: {},
    },
  }
}

function createNotificationIndex(): NotificationIndex {
  return {
    byDomain: {},
  }
}

function buildNotificationIndex(listByDomain: Partial<Record<DomainId, Notification[]>>) {
  const index = createNotificationIndex()

  for (const [domain, list] of Object.entries(listByDomain)) {
    if (!list) continue
    const domainIndex = createNotificationIndexPerDomain()

    list.forEach((notification) => {
      if (notification.session) {
        const all = domainIndex.session.all[notification.session] ?? []
        domainIndex.session.all[notification.session] = [...all, notification]
        if (!notification.viewed) {
          const unseen = domainIndex.session.unseen[notification.session] ?? []
          domainIndex.session.unseen[notification.session] = [...unseen, notification]
          domainIndex.session.unseenCount[notification.session] = unseen.length + 1
          if (notification.type === "error") domainIndex.session.unseenHasError[notification.session] = true
        }
      }

      if (notification.directory) {
        const all = domainIndex.project.all[notification.directory] ?? []
        domainIndex.project.all[notification.directory] = [...all, notification]
        if (!notification.viewed) {
          const unseen = domainIndex.project.unseen[notification.directory] ?? []
          domainIndex.project.unseen[notification.directory] = [...unseen, notification]
          domainIndex.project.unseenCount[notification.directory] = unseen.length + 1
          if (notification.type === "error") domainIndex.project.unseenHasError[notification.directory] = true
        }
      }
    })

    index.byDomain[domain as DomainId] = domainIndex
  }

  return index
}

export const { use: useNotification, provider: NotificationProvider } = createSimpleContext({
  name: "Notification",
  init: () => {
    const params = useParams()
    const globalSDK = useGlobalSDK()
    const globalSync = useGlobalSync()
    const platform = usePlatform()
    const settings = useSettings()
    const language = useLanguage()
    const server = useServer()

    const empty: Notification[] = []

    const currentDirectory = createMemo(() => {
      return decode64(params.dir)
    })

    const currentSession = createMemo(() => params.id)
    const currentDomain = createMemo(() => server.domain)

    const [store, setStore, _, ready] = persisted(
      {
        ...Persist.global("notification", ["notification.v1", "notification.v2"]),
        migrate(value) {
          if (!value || typeof value !== "object" || Array.isArray(value)) {
            return { byDomain: { [mainDomain]: [] as Notification[] } }
          }
          const data = value as Record<string, unknown>
          if ("byDomain" in data) return value
          const list = Array.isArray(data.list) ? (data.list as Notification[]) : []
          return { byDomain: { [mainDomain]: list } }
        },
      },
      createStore({
        byDomain: { [mainDomain]: [] as Notification[] } as Partial<Record<DomainId, Notification[]>>,
      }),
    )
    const [index, setIndex] = createStore<NotificationIndex>(buildNotificationIndex(store.byDomain))

    const [bell, setBell] = createStore<{ items: BellToast[] }>({ items: [] })
    const bellTimers = new Map<string, ReturnType<typeof setTimeout>>()

    const [titles, setTitles] = createStore<Record<string, string>>({})

    const pushToast = (input: {
      type: BellToast["type"]
      session?: string
      directory?: string
      title?: string
      description?: string
    }) => {
      if (meta.disposed) return
      const id = bellToastID(input.type, input.session)
      const item: BellToast = { ...input, id, time: Date.now() }
      const timer = bellTimers.get(id)
      if (timer) clearTimeout(timer)
      setBell("items", (list) => pushBellToast(list, item))
      bellTimers.set(
        id,
        setTimeout(() => {
          bellTimers.delete(id)
          setBell("items", (list) => removeBellToast(list, id))
        }, BELL_TOAST_TTL_MS),
      )
    }

    const dismissToast = (id: string) => {
      const timer = bellTimers.get(id)
      if (timer) {
        clearTimeout(timer)
        bellTimers.delete(id)
      }
      setBell("items", (list) => removeBellToast(list, id))
    }

    const dismissSessionToasts = (session: string) => {
      for (const toast of bell.items) {
        if (toast.session === session) dismissToast(toast.id)
      }
    }

    // Question/permission asks arrive from layout.tsx (per-session listener);
    // record them in the unread index and optionally surface a live bell toast.
    const pushActionNeeded = (input: {
      type: "question" | "permission"
      directory: string
      session: string
      title?: string
      live?: boolean
    }) => {
      if (meta.disposed) return
      const domain = domainFromDirectory(input.directory)
      const viewed = viewedInCurrentSession(input.directory, input.session)
      append(
        {
          directory: input.directory,
          time: Date.now(),
          viewed,
          type: input.type,
          session: input.session,
        },
        domain,
      )
      if (viewed) return
      cacheTitle(input.session, input.title ? { title: input.title } : undefined)
      if (!input.title) resolveTitle(input.directory, input.session)
      if (input.live === false) return
      pushToast({ type: input.type, session: input.session, directory: input.directory, title: input.title })
    }

    onCleanup(() => {
      bellTimers.forEach((timer) => clearTimeout(timer))
      bellTimers.clear()
    })

    const cacheTitle = (sessionID: string | undefined, session: { title?: string } | undefined) => {
      if (!sessionID || !session?.title) return
      if (titles[sessionID] === session.title) return
      setTitles(sessionID, session.title)
    }

    // Restoring unread issues reruns the bell effect before previous lookups finish.
    const pendingTitles = new Map<string, number>()
    const resolveTitle = (directory: string, sessionID?: string) => {
      if (!sessionID || titles[sessionID] || meta.disposed) return
      const domain = domainFromDirectory(directory)
      const url = server.currentFor(domain)?.http.url
      if (!url) return
      const key = JSON.stringify([domain, url, directory, sessionID])
      const pending = pendingTitles.get(key)
      if (pending !== undefined) {
        pendingTitles.set(key, pending + 1)
        return
      }
      pendingTitles.set(key, 0)
      console.debug(`[notification] title lookup start domain=${domain} session=${sessionID}`)
      void lookup(directory, sessionID)
        .then((session) => {
          if (meta.disposed || server.currentFor(domain)?.http.url !== url || titles[sessionID]) return
          cacheTitle(sessionID, session)
        })
        .catch((error) =>
          console.warn(`[notification] title lookup failed session=${sessionID} error=${String(error)}`),
        )
        .finally(() => {
          console.debug(`[notification] title lookup end session=${sessionID} joined=${pendingTitles.get(key)}`)
          pendingTitles.delete(key)
        })
    }

    const meta = { pruned: false, disposed: false }

    createEffect(() => {
      if (!ready() || meta.disposed) return
      const domains = Object.entries(store.byDomain)
        .map(([domain, list]) => {
          const unseen = (list ?? []).filter((notification) => !notification.viewed)
          return `${domain}:all=${list?.length ?? 0}:unseen=${unseen.length}:${
            unseen.map(notificationDebugValue).join(",") || "none"
          }`
        })
        .join("|")
      console.debug(`[notification] ready ${domains || "domains=none"}`)
    })

    const domainIndex = () => index.byDomain[currentDomain()] ?? createNotificationIndexPerDomain()

    const updateUnseen = (domain: DomainId, scope: "session" | "project", key: string, unseen: Notification[]) => {
      setIndex("byDomain", domain, scope, "unseen", key, unseen)
      setIndex("byDomain", domain, scope, "unseenCount", key, unseen.length)
      setIndex(
        "byDomain",
        domain,
        scope,
        "unseenHasError",
        key,
        unseen.some((notification) => notification.type === "error"),
      )
    }

    const appendToIndex = (notification: Notification, domain: DomainId) => {
      if (!index.byDomain[domain]) {
        setIndex("byDomain", domain, createNotificationIndexPerDomain())
      }

      if (notification.session) {
        setIndex("byDomain", domain, "session", "all", notification.session, (all = []) => [...all, notification])
        if (!notification.viewed) {
          setIndex("byDomain", domain, "session", "unseen", notification.session, (unseen = []) => [
            ...unseen,
            notification,
          ])
          setIndex("byDomain", domain, "session", "unseenCount", notification.session, (count = 0) => count + 1)
          if (notification.type === "error")
            setIndex("byDomain", domain, "session", "unseenHasError", notification.session, true)
        }
      }

      if (notification.directory) {
        setIndex("byDomain", domain, "project", "all", notification.directory, (all = []) => [...all, notification])
        if (!notification.viewed) {
          setIndex("byDomain", domain, "project", "unseen", notification.directory, (unseen = []) => [
            ...unseen,
            notification,
          ])
          setIndex("byDomain", domain, "project", "unseenCount", notification.directory, (count = 0) => count + 1)
          if (notification.type === "error")
            setIndex("byDomain", domain, "project", "unseenHasError", notification.directory, true)
        }
      }
    }

    const removeFromIndex = (notification: Notification, domain: DomainId) => {
      const domainIdx = index.byDomain[domain]
      if (!domainIdx) return

      if (notification.session) {
        setIndex("byDomain", domain, "session", "all", notification.session, (all = []) =>
          all.filter((n) => n !== notification),
        )
        if (!notification.viewed) {
          const unseen = (domainIdx.session.unseen[notification.session] ?? empty).filter((n) => n !== notification)
          updateUnseen(domain, "session", notification.session, unseen)
        }
      }

      if (notification.directory) {
        setIndex("byDomain", domain, "project", "all", notification.directory, (all = []) =>
          all.filter((n) => n !== notification),
        )
        if (!notification.viewed) {
          const unseen = (domainIdx.project.unseen[notification.directory] ?? empty).filter((n) => n !== notification)
          updateUnseen(domain, "project", notification.directory, unseen)
        }
      }
    }

    createEffect(() => {
      if (!ready()) return
      if (meta.pruned) return
      meta.pruned = true
      const prunedByDomain: Partial<Record<DomainId, Notification[]>> = {}
      for (const [domain, list] of Object.entries(store.byDomain)) {
        if (!list) continue
        prunedByDomain[domain as DomainId] = pruneNotifications(list)
      }
      batch(() => {
        setStore("byDomain", reconcile(prunedByDomain, { merge: false }))
        setIndex(reconcile(buildNotificationIndex(prunedByDomain), { merge: false }))
      })
    })

    const append = (notification: Notification, domain: DomainId) => {
      const domainList = store.byDomain[domain] ?? []
      const list = pruneNotifications([...domainList, notification])
      const keep = new Set(list)
      const removed = domainList.filter((n) => !keep.has(n))

      console.debug(
        `[notification] append domain=${domain} item=${notificationDebugValue(notification)} before=${domainList.length} after=${list.length} removed=${removed.length}`,
      )

      batch(() => {
        if (keep.has(notification)) appendToIndex(notification, domain)
        removed.forEach((n) => removeFromIndex(n, domain))
        setStore("byDomain", domain, list)
      })
    }

    const ackInFlight = new Set<string>()
    const ackQueue: Array<{ issueID: string; reason: string }> = []
    let ackRunning = false

    const drainAcknowledgeQueue = async () => {
      if (ackRunning) return
      ackRunning = true
      try {
        while (ackQueue.length > 0 && !meta.disposed) {
          const item = ackQueue.shift()!
          const runtime = globalSDK.forDomain(mainDomain)
          try {
            const result = await runtime.client.issue.mark({
              issueID: item.issueID,
              action: "acknowledge",
            })
            if (result.error) {
              console.debug(
                `[notification] issue-ack rejected reason=${item.reason} id=${item.issueID} error=${String(result.error)}`,
              )
            } else {
              console.debug(`[notification] issue-ack done reason=${item.reason} id=${item.issueID}`)
            }
          } catch (error) {
            console.debug(`[notification] issue-ack failed reason=${item.reason} id=${item.issueID} error=${String(error)}`)
          } finally {
            ackInFlight.delete(item.issueID)
          }
        }
      } finally {
        ackRunning = false
        if (ackQueue.length > 0 && !meta.disposed) void drainAcknowledgeQueue()
      }
    }

    const acknowledgeIssues = (issueIDs: readonly string[], reason: string) => {
      const queued: string[] = []
      for (const issueID of issueIDs) {
        if (!issueID || ackInFlight.has(issueID)) continue
        ackInFlight.add(issueID)
        ackQueue.push({ issueID, reason })
        queued.push(issueID)
      }
      if (queued.length === 0) return
      console.debug(
        `[notification] issue-ack enqueue reason=${reason} count=${queued.length} ids=${queued.join(",")}`,
      )
      void drainAcknowledgeQueue()
    }

    let restoredIssueServer = ""
    createEffect(() => {
      if (!ready()) return
      const runtime = globalSDK.forDomain(mainDomain)
      if (restoredIssueServer === runtime.url) return
      restoredIssueServer = runtime.url
      void runtime.client.issue
        .list({ attention: "true", limit: "100" })
        .then((result) => {
          if (meta.disposed || restoredIssueServer !== runtime.url) return
          const plan = planIssueRestore(result.data ?? [], store.byDomain, domainFromDirectory)
          for (const entry of plan.toAppend) {
            append(entry.notification, entry.domain)
          }
          if (plan.toAcknowledge.length > 0) {
            acknowledgeIssues(plan.toAcknowledge, "restore-backfill")
          }
          console.debug(
            `[notification] restored unresolved issues fetched=${result.data?.length ?? 0} appended=${plan.toAppend.length} backfillAck=${plan.toAcknowledge.length} sound=false`,
          )
        })
        .catch((error) => console.debug(`[notification] issue restore unavailable error=${String(error)}`))
    })

    const lookup = async (directory: string, sessionID?: string) => {
      if (!sessionID) return undefined
      const [syncStore] = globalSync.child(directory, { bootstrap: false })
      const match = Binary.search(syncStore.session, sessionID, (s) => s.id)
      if (match.found) return syncStore.session[match.index]
      const domain = domainFromDirectory(directory)
      return globalSDK
        .forDomain(domain)
        .client.session.get({ directory, sessionID })
        .then((x) => x.data)
        .catch(() => undefined)
    }

    const viewedInCurrentSession = (directory: string, sessionID?: string) => {
      const activeDirectory = currentDirectory()
      const activeSession = currentSession()
      if (!activeDirectory) return false
      if (!activeSession) return false
      if (!sessionID) return false
      if (directory !== activeDirectory) return false
      return sessionID === activeSession
    }

    const isQuickAssistantSession = (directory: string) => {
      const config = globalSync.data.path.config
      if (!config) return false
      return normalizePath(directory) === normalizePath(joinPath(config, QUICK_ASSISTANT_DIR))
    }

    const handleSessionIdle = (
      directory: string,
      event: { properties: { sessionID?: string } },
      time: number,
      domain: DomainId,
    ) => {
      const sessionID = event.properties.sessionID
      console.debug(
        `[notification] idle received domain=${domain} directory=${directory} session=${sessionID ?? "none"}`,
      )
      void lookup(directory, sessionID).then(async (session) => {
        console.debug(
          `[notification] idle lookup directory=${directory} session=${sessionID ?? "none"} found=${session ? 1 : 0} parent=${session?.parentID ?? "none"} archived=${session?.time.archived ?? "none"}`,
        )
        if (meta.disposed) {
          console.debug(
            `[notification] idle skip reason=disposed directory=${directory} session=${sessionID ?? "none"}`,
          )
          return
        }
        if (!shouldNotifyTurnComplete(session)) {
          console.debug(
            `[notification] idle skip reason=not-notifiable directory=${directory} session=${sessionID ?? "none"}`,
          )
          return
        }
        if (isQuickAssistantSession(directory)) {
          console.debug(
            `[notification] idle skip reason=quick-assistant directory=${directory} session=${sessionID ?? "none"}`,
          )
          return
        }

        const latest = await globalSDK
          .forDomain(domain)
          .client.session.messages({ directory, sessionID: sessionID!, limit: 1 })
          .then((result) => result.data?.at(-1)?.info)
          .catch(() => undefined)
        if (meta.disposed || !shouldNotifySuccessfulTurn(latest)) {
          console.debug(
            `[notification] idle skip reason=not-success directory=${directory} session=${sessionID ?? "none"}`,
          )
          return
        }

        if (settings.sounds.agentEnabled()) {
          void playSoundById(settings.sounds.agent())
        }

        const viewed = viewedInCurrentSession(directory, sessionID)
        append(
          {
            directory,
            time,
            viewed,
            type: "turn-complete",
            session: sessionID,
          },
          domain,
        )
        if (!viewed) {
          cacheTitle(sessionID, session)
          pushToast({ type: "turn-complete", session: sessionID, directory, title: session?.title })
        }

        const href = `/${base64Encode(directory)}/session/${sessionID}`
        if (settings.notifications.agent()) {
          void platform.notify(language.t("notification.session.responseReady.title"), session.title ?? sessionID, href)
        }
      })
    }

    const handleSessionError = (
      directory: string,
      event: {
        properties: {
          sessionID?: string
          issueID?: string
          attentionKey?: string
          error?: EventSessionError["properties"]["error"]
        }
      },
      time: number,
      domain: DomainId,
    ) => {
      const sessionID = event.properties.sessionID
      if (
        event.properties.error?.name === "MessageAbortedError" ||
        event.properties.error?.name === "ContextOverflowError"
      )
        return
      console.debug(
        `[notification] error received domain=${domain} directory=${directory} session=${sessionID ?? "none"}`,
      )
      void lookup(directory, sessionID).then(async (session) => {
        console.debug(
          `[notification] error lookup directory=${directory} session=${sessionID ?? "none"} found=${session ? 1 : 0} parent=${session?.parentID ?? "none"}`,
        )
        if (meta.disposed) {
          console.debug(
            `[notification] error skip reason=disposed directory=${directory} session=${sessionID ?? "none"}`,
          )
          return
        }
        if (session?.parentID) {
          console.debug(`[notification] error skip reason=child directory=${directory} session=${sessionID}`)
          return
        }

        const claimed =
          event.properties.issueID && platform.claimNotification
            ? await platform
                .claimNotification(event.properties.attentionKey ?? event.properties.issueID)
                .catch(() => false)
            : true
        if (meta.disposed) return
        if (claimed && settings.sounds.errorsEnabled()) {
          void logErrorSound(platform, {
            directory,
            sessionID,
            sessionTitle: session?.title,
            sound: settings.sounds.errors(),
            error: "error" in event.properties ? event.properties.error : undefined,
          })
          void playSoundById(settings.sounds.errors())
        }

        const error = "error" in event.properties ? event.properties.error : undefined
        const viewed = event.properties.issueID ? false : viewedInCurrentSession(directory, sessionID)
        append(
          {
            directory,
            time,
            viewed,
            type: "error",
            session: sessionID,
            error,
            issueID: event.properties.issueID,
          },
          domain,
        )
        {
          cacheTitle(sessionID, session)
          pushToast({
            type: "error",
            session: sessionID,
            directory,
            title: formatServerError(error, language.t, language.t("notification.session.error.fallbackDescription")),
            description: session?.title,
          })
        }
        const description = formatServerError(
          error,
          language.t,
          language.t("notification.session.error.fallbackDescription"),
        )
        const href = sessionID ? `/${base64Encode(directory)}/session/${sessionID}` : `/${base64Encode(directory)}`
        if (
          claimed &&
          settings.notifications.errors() &&
          (document.visibilityState === "hidden" || !document.hasFocus())
        ) {
          void platform.notify(
            language.t("notification.session.error.title"),
            description.length > 4000 ? description.slice(0, 3960) + " ... Open the session for details." : description,
            href,
          )
        }
      })
    }

    const unsub = globalSDK.listenAll((e) => {
      const event = e.details
      if (event.type === "issue.updated") {
        const { issue, notify } = event.properties
        console.debug(`[notification] issue id=${issue.id} state=${issue.state} notify=${notify}`)
        if (issue.state === "resolved" || issue.state === "cancelled" || issue.acknowledgedAt || issue.readAt) {
          const issueDomain = domainFromDirectory(issue.directory)
          const current = store.byDomain[issueDomain] ?? []
          let changed = false
          const next = current.map((item) => {
            if (item.type === "error" && item.issueID === issue.id && !item.viewed) {
              changed = true
              return { ...item, viewed: true }
            }
            return item
          })
          if (changed) {
            batch(() => {
              setStore("byDomain", issueDomain, next)
              setIndex(reconcile(buildNotificationIndex(store.byDomain), { merge: false }))
            })
          }
          dismissToast(bellToastID("error", issue.sessionID))
        }
        if (!notify) return
        handleSessionError(
          issue.directory,
          {
            properties: {
              sessionID: issue.sessionID,
              issueID: issue.id,
              attentionKey: `${issue.id}:${issue.updatedAt}`,
              error: { name: "UnknownError", data: { message: issue.message } },
            },
          },
          issue.updatedAt,
          domainFromDirectory(issue.directory),
        )
        return
      }
      if (event.type !== "session.idle" && event.type !== "session.error") return
      if (event.type === "session.error" && event.properties.issueID) return

      const directory = e.name
      const domain = e.domain
      const time = Date.now()
      console.debug(`[notification] event type=${event.type} domain=${domain} directory=${directory}`)
      if (event.type === "session.idle") {
        handleSessionIdle(directory, event, time, domain)
        return
      }
      handleSessionError(directory, event, time, domain)
    })

    const markCurrent = () => {
      const directory = currentDirectory()
      const session = currentSession()
      const domain = currentDomain()
      if (!directory) {
        console.debug(`[notification] mark-current skip reason=no-directory domain=${domain}`)
        return
      }
      if (!session) {
        console.debug(`[notification] mark-current skip reason=no-session domain=${domain} directory=${directory}`)
        return
      }
      const domainIdx = index.byDomain[domain]
      if (!domainIdx) {
        console.debug(
          `[notification] mark-current skip reason=no-domain-index domain=${domain} directory=${directory} session=${session}`,
        )
        return
      }
      const unseen = domainIdx.session.unseen[session] ?? empty
      console.debug(
        `[notification] mark-current inspect domain=${domain} directory=${directory} session=${session} unseen=${
          unseen.map(notificationDebugValue).join(",") || "none"
        }`,
      )
      if (unseen.length === 0) return
      if (!unseen.some((item) => item.directory === directory)) {
        console.debug(
          `[notification] mark-current skip reason=directory-mismatch directory=${directory} session=${session}`,
        )
        return
      }

      const domainList = store.byDomain[domain] ?? []
      const nextList = markCurrentNotifications(domainList, session, directory)
      if (nextList === domainList) return
      console.debug(`[notification] mark-current apply domain=${domain} directory=${directory} session=${session}`)
      batch(() => {
        setStore("byDomain", domain, nextList)
        setIndex("byDomain", domain, buildNotificationIndex({ [domain]: nextList }).byDomain[domain]!)
      })
    }

    createEffect(() => {
      if (!ready()) return
      currentDirectory()
      currentSession()
      markCurrent()
    })

    const syncCurrent = () => {
      if (document.visibilityState === "hidden") return
      markCurrent()
    }

    window.addEventListener("focus", syncCurrent)
    document.addEventListener("visibilitychange", syncCurrent)
    onCleanup(() => {
      meta.disposed = true
      unsub()
      window.removeEventListener("focus", syncCurrent)
      document.removeEventListener("visibilitychange", syncCurrent)
    })

    return {
      ready,
      bell: {
        toasts() {
          return bell.items
        },
        dismiss: dismissToast,
        dismissSession: dismissSessionToasts,
      },
      pushActionNeeded,
      titleOf(session: string | undefined) {
        if (!session) return undefined
        return titles[session]
      },
      resolveTitle,
      unseenTotal() {
        const list = store.byDomain[currentDomain()] ?? empty
        return list.reduce((count, notification) => (notification.viewed ? count : count + 1), 0)
      },
      unseenHasError() {
        const list = store.byDomain[currentDomain()] ?? empty
        return list.some((notification) => !notification.viewed && notification.type === "error")
      },
      unseenList() {
        const list = store.byDomain[currentDomain()] ?? empty
        const unseen = list.filter((notification) => !notification.viewed)
        return unseen.slice().reverse()
      },
      markAllViewed() {
        const domain = currentDomain()
        const list = store.byDomain[domain] ?? empty
        const unseen = list.filter((notification) => !notification.viewed)
        if (unseen.length === 0) return
        const issueIDs = collectIssueIDs(unseen)
        const domainIdx = index.byDomain[domain]
        batch(() => {
          setStore("byDomain", domain, (notification) => !notification.viewed, "viewed", true)
          if (domainIdx) {
            for (const key of Object.keys(domainIdx.session.unseen)) updateUnseen(domain, "session", key, [])
            for (const key of Object.keys(domainIdx.project.unseen)) updateUnseen(domain, "project", key, [])
          }
        })
        bellTimers.forEach((timer) => clearTimeout(timer))
        bellTimers.clear()
        setBell("items", [])
        acknowledgeIssues(issueIDs, "mark-all-viewed")
      },
      session: {
        all(session: string) {
          return domainIndex().session.all[session] ?? empty
        },
        unseen(session: string) {
          return domainIndex().session.unseen[session] ?? empty
        },
        unseenCount(session: string) {
          return domainIndex().session.unseenCount[session] ?? 0
        },
        unseenHasError(session: string) {
          return domainIndex().session.unseenHasError[session] ?? false
        },
        markViewed(session: string) {
          const domain = currentDomain()
          const domainIdx = index.byDomain[domain]
          if (!domainIdx) return
          const unseen = domainIdx.session.unseen[session] ?? empty
          console.debug(
            `[notification] mark-session-viewed domain=${domain} session=${session} unseen=${
              unseen.map(notificationDebugValue).join(",") || "none"
            }`,
          )
          if (!unseen.length) return
          const issueIDs = collectIssueIDs(unseen)

          const projects = [
            ...new Set(unseen.flatMap((notification) => (notification.directory ? [notification.directory] : []))),
          ]
          batch(() => {
            setStore("byDomain", domain, (n) => n.session === session && !n.viewed, "viewed", true)
            updateUnseen(domain, "session", session, [])
            projects.forEach((directory) => {
              const next = (domainIdx.project.unseen[directory] ?? empty).filter(
                (notification) => notification.session !== session,
              )
              updateUnseen(domain, "project", directory, next)
            })
          })
          acknowledgeIssues(issueIDs, `session:${session}`)
        },
      },
      project: {
        all(directory: string) {
          const domain = domainFromDirectory(directory)
          const domainIdx = index.byDomain[domain] ?? createNotificationIndexPerDomain()
          return domainIdx.project.all[directory] ?? empty
        },
        unseen(directory: string) {
          const domain = domainFromDirectory(directory)
          const domainIdx = index.byDomain[domain] ?? createNotificationIndexPerDomain()
          return domainIdx.project.unseen[directory] ?? empty
        },
        unseenCount(directory: string) {
          const domain = domainFromDirectory(directory)
          const domainIdx = index.byDomain[domain] ?? createNotificationIndexPerDomain()
          return domainIdx.project.unseenCount[directory] ?? 0
        },
        unseenHasError(directory: string) {
          const domain = domainFromDirectory(directory)
          const domainIdx = index.byDomain[domain] ?? createNotificationIndexPerDomain()
          return domainIdx.project.unseenHasError[directory] ?? false
        },
        markViewed(directory: string) {
          const domain = domainFromDirectory(directory)
          const domainIdx = index.byDomain[domain]
          if (!domainIdx) return
          const unseen = domainIdx.project.unseen[directory] ?? empty
          console.debug(
            `[notification] mark-project-viewed domain=${domain} directory=${directory} unseen=${
              unseen.map(notificationDebugValue).join(",") || "none"
            }`,
          )
          if (!unseen.length) return
          const issueIDs = collectIssueIDs(unseen)

          const sessions = [
            ...new Set(unseen.flatMap((notification) => (notification.session ? [notification.session] : []))),
          ]
          batch(() => {
            setStore("byDomain", domain, (n) => n.directory === directory && !n.viewed, "viewed", true)
            updateUnseen(domain, "project", directory, [])
            sessions.forEach((session) => {
              const next = (domainIdx.session.unseen[session] ?? empty).filter(
                (notification) => notification.directory !== directory,
              )
              updateUnseen(domain, "session", session, next)
            })
          })
          acknowledgeIssues(issueIDs, `project:${directory}`)
        },
      },
    }
  },
})
