import { batch, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { createStore, reconcile, unwrap } from "solid-js/store"
import { createSimpleContext } from "@opencode-ai/ui/context"
import { working } from "@opencode-ai/ui/session-activity"
import type { PermissionRequest, ProviderListResponse, QuestionRequest, Session } from "@opencode-ai/sdk/v2/client"
import { sessionPermissionRequests, sessionQuestionRequests } from "@/pages/session/composer/session-request-tree"
import { buildRequestParts } from "@/components/prompt-input/build-request-parts"
import { promptText } from "@/components/prompt-input/prompt-text"
import { quickPromptText } from "@/components/quick-assistant/editor-model"
import type { ImageAttachmentPart, Prompt } from "@/context/prompt"
import { useGlobalSDK } from "@/context/global-sdk"
import { useGlobalSync } from "@/context/global-sync"
import type { State } from "@/context/global-sync/types"
import { usePlatform } from "@/context/platform"
import { useServer } from "@/context/server"
import { useSettings } from "@/context/settings"
import { Identifier } from "@/utils/id"
import { Persist, persisted } from "@/utils/persist"
import { authTokenFromCredentials } from "@/utils/server"
import {
  buildQuickQAPrompt,
  matchQuickQAForBubble,
  migrateQuickQAState,
  quickQATitle,
  type QuickQAAnchor,
  type QuickQAChannel,
  type QuickQAItem,
  type QuickQAState,
} from "./quick-qa-model"

function joinPath(root: string, child: string) {
  const slash = /^[A-Za-z]:\\|\\\\/.test(root) || root.includes("\\") ? "\\" : "/"
  return root.replace(/[\\/]+$/, "") + slash + child
}

function validModel(store: State | undefined, model: { providerID: string; modelID: string } | undefined) {
  if (!model) return false
  if (!store) return true
  const provider = store.provider.all.find((item) => item.id === model.providerID)
  if (!provider) return false
  if (!store.provider.connected.includes(model.providerID)) return false
  return !!provider.models[model.modelID]
}

function pickFallbackModel(provider: ProviderListResponse | undefined, connected: Set<string>) {
  if (!provider) return undefined
  for (const item of provider.all) {
    if (!connected.has(item.id)) continue
    const preferred = provider.default[item.id]
    if (preferred && item.models[preferred]) {
      return { providerID: item.id, modelID: preferred }
    }
    const first = Object.values(item.models)[0]
    if (first) return { providerID: item.id, modelID: first.id }
  }
  return undefined
}

function pickAgent(store: State | undefined, preferred?: string) {
  if (!store?.agent?.length) return preferred ?? "build"
  const nonSubagent = store.agent.filter((item) => item.mode !== "subagent")
  if (preferred && nonSubagent.some((item) => item.name === preferred)) return preferred
  const assistant = nonSubagent.find((item) => item.name === "assistant")
  if (assistant) return assistant.name
  const build = nonSubagent.find((item) => item.name === "build")
  if (build) return build.name
  return nonSubagent[0]?.name ?? store.agent[0]?.name ?? "build"
}

function stripExcerpt(item: QuickQAItem): QuickQAItem {
  return {
    id: item.id,
    anchor: {
      sessionID: item.anchor.sessionID,
      directory: item.anchor.directory,
      turnID: item.anchor.turnID,
      role: item.anchor.role,
      ...(item.anchor.messageID ? { messageID: item.anchor.messageID } : {}),
      selectedMarkdown: item.anchor.selectedMarkdown,
      selectedText: item.anchor.selectedText,
      prefix: item.anchor.prefix,
      suffix: item.anchor.suffix,
      messageExcerpt: "",
    },
    ...(item.qaSessionID ? { qaSessionID: item.qaSessionID } : {}),
    ...(item.qaDirectory ? { qaDirectory: item.qaDirectory } : {}),
    ...(item.qaChannel ? { qaChannel: { ...item.qaChannel } } : {}),
    turns: item.turns.map((t) => ({ ...t })),
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  }
}

function toWirePayload(item: QuickQAItem) {
  return {
    id: item.id,
    anchor: {
      sessionID: item.anchor.sessionID,
      directory: item.anchor.directory,
      turnID: item.anchor.turnID,
      role: item.anchor.role,
      ...(item.anchor.messageID ? { messageID: item.anchor.messageID } : {}),
      selectedMarkdown: item.anchor.selectedMarkdown,
      selectedText: item.anchor.selectedText,
      prefix: item.anchor.prefix,
      suffix: item.anchor.suffix,
    },
    ...(item.qaSessionID ? { qaSessionID: item.qaSessionID } : {}),
    ...(item.qaDirectory ? { qaDirectory: item.qaDirectory } : {}),
    ...(item.qaChannel ? { qaChannel: { ...item.qaChannel } } : {}),
    turns: item.turns.map((t) => ({ ...t })),
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  }
}

type QuickQAImage = { url: string; filename?: string }

const QA_HISTORY_LIMIT = 100

export type QuickQAAskInput = {
  anchor: QuickQAAnchor
  question: string
  prompt?: Prompt
  itemID?: string
  sessionModel?: { providerID: string; modelID: string }
  sessionAgent?: string
  model?: { providerID: string; modelID: string }
  agent?: string
  variant?: string
  channel?: QuickQAChannel
}

export const { use: useQuickQA, provider: QuickQAProvider } = createSimpleContext({
  name: "QuickQA",
  init: () => {
    const globalSDK = useGlobalSDK()
    const globalSync = useGlobalSync()
    const platform = usePlatform()
    const server = useServer()
    const settings = useSettings()

    // Lightweight local cache + legacy fallback; SQLite on the backend is the source of truth.
    const [saved, setSaved, , ready] = persisted<QuickQAState>(
      { ...Persist.global("quick-qa", ["quick-qa.v1"]), migrate: migrateQuickQAState },
      createStore<QuickQAState>({ items: [] }),
    )

    const [runtime, setRuntime] = createStore<{
      sending: Record<string, boolean | undefined>
      error: Record<string, string | undefined>
      pendingUserMsg: Record<string, string | undefined>
      // In-memory only: images of a just-sent user turn until the QA session's own parts arrive.
      pendingImages: Record<string, QuickQAImage[] | undefined>
    }>({
      sending: {},
      error: {},
      pendingUserMsg: {},
      pendingImages: {},
    })

    const [pendingOpenID, setPendingOpenID] = createSignal<string | undefined>()

    const qaRoot = createMemo(() => {
      const base = globalSync.data.path.config
      if (!base) return ""
      const raw = joinPath(base, "quick-assistant")
      return platform.os === "windows" ? raw.replace(/\//g, "\\") : raw
    })

    const apiFetch = async (path: string, init?: RequestInit): Promise<Response | undefined> => {
      const base = globalSDK.url
      if (!base) return undefined
      const url = `${base.replace(/\/+$/, "")}${path}`
      const headers = new Headers(init?.headers)
      if (init?.body && !headers.has("content-type")) headers.set("content-type", "application/json")
      const http = server.current?.http
      if (http?.password) {
        headers.set("Authorization", `Basic ${authTokenFromCredentials({ username: http.username, password: http.password })}`)
      }
      const fn = platform.fetch ?? globalThis.fetch
      return fn(url, { ...init, headers })
    }

    // Track which session IDs have been queried so window focus refreshes only active sessions.
    const trackedSessions = new Set<string>()
    const inFlightFetches = new Map<string, Promise<void>>()
    const upsertTimers = new Map<string, ReturnType<typeof setTimeout>>()

    const persistItemToBackend = async (item: QuickQAItem) => {
      const clean = stripExcerpt(item)
      try {
        const res = await apiFetch(`/session/quick-qa/${encodeURIComponent(clean.id)}`, {
          method: "PUT",
          body: JSON.stringify(toWirePayload(clean)),
        })
        if (!res) return
        if (!res.ok) {
          console.warn(`[quick-qa] sqlite upsert failed id=${clean.id} status=${res.status}`)
          return
        }
        console.debug(`[quick-qa] sqlite upsert ok id=${clean.id} turns=${clean.turns.length}`)
      } catch (err) {
        console.warn(`[quick-qa] sqlite upsert error id=${clean.id} error=${String(err)}`)
      }
    }

    const scheduleUpsert = (itemID: string, delayMs = 280) => {
      const existing = upsertTimers.get(itemID)
      if (existing) clearTimeout(existing)
      upsertTimers.set(
        itemID,
        setTimeout(() => {
          upsertTimers.delete(itemID)
          const item = unwrap(saved.items).find((entry) => entry.id === itemID)
          if (item) void persistItemToBackend(item)
        }, delayMs),
      )
    }

    const deleteItemFromBackend = async (itemID: string) => {
      try {
        const res = await apiFetch(`/session/quick-qa/${encodeURIComponent(itemID)}`, {
          method: "DELETE",
        })
        if (!res) return
        if (!res.ok) {
          console.warn(`[quick-qa] sqlite delete failed id=${itemID} status=${res.status}`)
          return
        }
        console.debug(`[quick-qa] sqlite delete ok id=${itemID}`)
      } catch (err) {
        console.warn(`[quick-qa] sqlite delete error id=${itemID} error=${String(err)}`)
      }
    }

    const fetchSessions = async (sessionIDs: readonly string[], force = false) => {
      const ids = Array.from(new Set(sessionIDs.map((id) => id.trim()).filter(Boolean)))
      if (!ids.length) return
      const key = ids.slice().sort().join(",")
      if (!force && inFlightFetches.has(key)) return inFlightFetches.get(key)
      for (const id of ids) trackedSessions.add(id)

      const run = (async () => {
        try {
          const res = await apiFetch(`/session/quick-qa?sessionIDs=${encodeURIComponent(key)}`)
          if (!res || !res.ok) {
            if (res && res.status !== 404) {
              console.warn(`[quick-qa] sqlite list failed status=${res.status} sessions=${ids.length}`)
            }
            return
          }
          const data = (await res.json()) as unknown
          if (!Array.isArray(data)) return
          const remoteItems = migrateQuickQAState({ items: data }).items.map(stripExcerpt)
          const queriedSet = new Set(ids)
          const remoteById = new Map(remoteItems.map((item) => [item.id, item]))

          // Replace queried sessions' items with SQLite truth (preserving any currently-sending optimistic item).
          const next: QuickQAItem[] = []
          const included = new Set<string>()
          for (const existing of unwrap(saved.items)) {
            if (!queriedSet.has(existing.anchor.sessionID)) {
              next.push(stripExcerpt(existing))
              included.add(existing.id)
              continue
            }
            const remote = remoteById.get(existing.id)
            if (remote) {
              next.push(existing.updatedAt > remote.updatedAt ? stripExcerpt(existing) : remote)
              included.add(existing.id)
            } else if (runtime.sending[existing.id]) {
              next.push(stripExcerpt(existing))
              included.add(existing.id)
            }
          }
          for (const remote of remoteItems) {
            if (included.has(remote.id)) continue
            next.push(remote)
            included.add(remote.id)
          }
          next.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
          setSaved("items", reconcile(next, { key: "id" }))
          console.debug(`[quick-qa] sqlite list synced sessions=${ids.length} remote=${remoteItems.length}`)
        } catch (err) {
          console.warn(`[quick-qa] sqlite list error error=${String(err)}`)
        } finally {
          inFlightFetches.delete(key)
        }
      })()

      inFlightFetches.set(key, run)
      return run
    }

    const ensureLoaded = (sessionIDs: readonly string[]) => {
      void fetchSessions(sessionIDs)
    }

    // One-time migration of any legacy local or quick-qa.json records into SQLite.
    let migratedLegacy = false
    createEffect(() => {
      if (migratedLegacy || !ready() || !globalSDK.url) return
      migratedLegacy = true
      void (async () => {
        const candidates = new Map<string, QuickQAItem>()
        for (const item of unwrap(saved.items)) {
          candidates.set(item.id, stripExcerpt(item))
        }
        const root = qaRoot()
        if (root && platform.platform === "desktop" && platform.readLocalFile) {
          const legacyFile = joinPath(root, "quick-qa.json")
          const raw = await platform.readLocalFile(legacyFile).catch(() => null)
          if (raw) {
            try {
              const parsed = migrateQuickQAState(JSON.parse(raw))
              for (const item of parsed.items) {
                const prev = candidates.get(item.id)
                if (!prev || item.updatedAt > prev.updatedAt) {
                  candidates.set(item.id, stripExcerpt(item))
                }
              }
            } catch {
              // ignore malformed legacy file
            }
          }
        }
        if (!candidates.size) return
        // Strip legacy messageExcerpt from local cache immediately.
        setSaved("items", reconcile(Array.from(candidates.values()), { key: "id" }))
        let migratedCount = 0
        for (const item of candidates.values()) {
          const res = await apiFetch(`/session/quick-qa/${encodeURIComponent(item.id)}`, {
            method: "PUT",
            body: JSON.stringify(toWirePayload(item)),
          }).catch(() => undefined)
          if (res?.ok) migratedCount++
          if (res?.status === 404) return
        }
        if (migratedCount > 0) {
          console.info(`[quick-qa] migrated legacy items to sqlite count=${migratedCount}`)
        }
      })()
    })

    // Refresh currently-tracked sessions when switching back to this window (e.g. installed <-> dev app).
    createEffect(() => {
      const onFocus = () => {
        if (trackedSessions.size > 0) void fetchSessions(Array.from(trackedSessions), true)
      }
      const onVisibility = () => {
        if (document.visibilityState === "visible" && trackedSessions.size > 0) {
          void fetchSessions(Array.from(trackedSessions), true)
        }
      }
      window.addEventListener("focus", onFocus)
      document.addEventListener("visibilitychange", onVisibility)
      onCleanup(() => {
        window.removeEventListener("focus", onFocus)
        document.removeEventListener("visibilitychange", onVisibility)
        for (const t of upsertTimers.values()) clearTimeout(t)
        upsertTimers.clear()
      })
    })

    const childStore = createMemo(() => {
      const dir = qaRoot()
      if (!dir) return undefined
      return globalSync.child(dir)
    })

    const qaData = createMemo(() => childStore()?.[0])

    // Sync live streamed assistant responses from qaData into state and persist to SQLite.
    createEffect(() => {
      const store = qaData()
      if (!store) return
      for (let i = 0; i < saved.items.length; i++) {
        const item = saved.items[i]
        const sid = item.qaSessionID
        if (!sid) continue
        const msgs = store.message[sid]
        if (!msgs?.length) continue
        const assistants = msgs.filter((m) => m.role === "assistant")
        if (!assistants.length) continue
        const latest = assistants[assistants.length - 1]
        const parts = store.part[latest.id] ?? []
        const text = parts
          .flatMap((p) => (p.type === "text" && !p.synthetic && !p.ignored ? [p.text] : []))
          .join("\n\n")
          .trim()
        if (!text) continue
        const existingIndex = item.turns.findIndex((t) => t.id === latest.id)
        if (existingIndex >= 0) {
          if (item.turns[existingIndex].text !== text) {
            setSaved("items", i, "turns", existingIndex, "text", text)
            setSaved("items", i, "updatedAt", Date.now())
            scheduleUpsert(item.id)
          }
        } else {
          setSaved("items", i, "turns", item.turns.length, {
            id: latest.id,
            role: "assistant",
            text,
            createdAt: Date.now(),
          })
          setSaved("items", i, "updatedAt", Date.now())
          scheduleUpsert(item.id)
        }
      }
    })

    const directoryFor = (item: QuickQAItem | undefined): string =>
      item?.qaDirectory || qaRoot() || item?.anchor.directory || ""

    const storeFor = (item: QuickQAItem | undefined): State | undefined => {
      const dir = directoryFor(item)
      if (!dir) return undefined
      return globalSync.child(dir)[0]
    }

    const isBusy = (item: QuickQAItem | undefined): boolean => {
      if (!item) return false
      if (runtime.sending[item.id]) return true
      const sid = item.qaSessionID
      const store = storeFor(item)
      if (!sid || !store) return false
      const msgs = store.message[sid] ?? []
      return working(store.session_status[sid], msgs)
    }

    const permissions = (item: QuickQAItem | undefined): PermissionRequest[] => {
      const sid = item?.qaSessionID
      const store = storeFor(item)
      if (!sid || !store) return []
      return sessionPermissionRequests(store.session, store.permission, sid)
    }

    const questions = (item: QuickQAItem | undefined): QuestionRequest[] => {
      const sid = item?.qaSessionID
      const store = storeFor(item)
      if (!sid || !store) return []
      return sessionQuestionRequests(store.session, store.question, sid)
    }

    // User-turn images are read from the QA child session's message parts (turn.id === messageID),
    // so the original image data is never duplicated into the quick-qa cache or SQLite record.
    const turnImages = (item: QuickQAItem | undefined, turnID: string): QuickQAImage[] => {
      const parts = storeFor(item)?.part[turnID] ?? []
      const images = parts.flatMap((p) =>
        p.type === "file" && p.url.startsWith("data:") && p.mime.startsWith("image/") ? [p] : [],
      )
      const pending = runtime.pendingImages[turnID]
      return pending && pending.length > images.length ? pending : images
    }

    const historyLoads = new Set<string>()
    const loadHistory = async (item: QuickQAItem) => {
      const sid = item.qaSessionID
      const dir = directoryFor(item)
      if (!sid || !dir || runtime.sending[item.id]) return
      const key = `${dir}\n${sid}`
      const store = storeFor(item)
      const users = item.turns.filter((t) => t.role === "user")
      for (const turn of users) {
        const pending = runtime.pendingImages[turn.id]
        if (pending && turnImages(item, turn.id) !== pending) setRuntime("pendingImages", turn.id, undefined)
      }
      const missing = () => users.some((t) => !store?.part[t.id]?.length || runtime.pendingImages[t.id])
      if (!missing() || historyLoads.has(key)) return
      historyLoads.add(key)
      console.debug(`[quick-qa] history load start id=${item.id} qaSession=${sid} dir=${dir}`)
      try {
        let before: string | undefined
        do {
          const page = await globalSync.session.messages.load({
            directory: dir, sessionID: sid, limit: QA_HISTORY_LIMIT, mode: "prepend", before,
          })
          console.debug(`[quick-qa] history page qaSession=${sid} count=${page.count} committed=${page.committed}`)
          if (!page.committed || !page.cursor || page.cursor === before) break
          before = page.cursor
        } while (missing())
      } catch (err) {
        console.warn(`[quick-qa] history load failed id=${item.id} qaSession=${sid} error=${String(err)}`)
      } finally {
        historyLoads.delete(key)
      }
    }

    const streamingText = (item: QuickQAItem | undefined): string => {
      if (!item?.qaSessionID) return ""
      const store = storeFor(item)
      if (!store) return ""
      const msgs = store.message[item.qaSessionID] ?? []
      const latest = [...msgs].reverse().find((m) => m.role === "assistant")
      if (!latest) return ""
      const parts = store.part[latest.id] ?? []
      return parts
        .flatMap((p) => (p.type === "text" && !p.synthetic && !p.ignored ? [p.text] : []))
        .join("\n\n")
        .trim()
    }

    const ask = async (input: QuickQAAskInput): Promise<QuickQAItem | undefined> => {
      const question = input.question.trim()
      if (!question) return undefined

      const now = Date.now()
      const userTurnID = Identifier.ascending("message")
      let targetID = input.itemID
      let isFirstTurn = false

      if (targetID) {
        const idx = saved.items.findIndex((item) => item.id === targetID)
        if (idx >= 0) {
          isFirstTurn = saved.items[idx].turns.length === 0
          setSaved("items", idx, "turns", saved.items[idx].turns.length, {
            id: userTurnID,
            role: "user",
            text: question,
            createdAt: now,
          })
          setSaved("items", idx, "updatedAt", now)
        } else {
          targetID = undefined
        }
      }

      if (!targetID) {
        targetID = crypto.randomUUID()
        isFirstTurn = true
        const createdItem = stripExcerpt({
          id: targetID,
          anchor: input.anchor,
          turns: [{ id: userTurnID, role: "user", text: question, createdAt: now }],
          createdAt: now,
          updatedAt: now,
        })
        setSaved("items", saved.items.length, createdItem)
      }

      const itemID = targetID
      trackedSessions.add(input.anchor.sessionID)
      setRuntime("sending", itemID, true)
      setRuntime("error", itemID, undefined)
      setRuntime("pendingUserMsg", itemID, userTurnID)
      const images = input.prompt?.filter((part): part is ImageAttachmentPart => part.type === "image") ?? []
      if (images.length) {
        setRuntime("pendingImages", userTurnID, images.map((img) => ({ url: img.dataUrl, filename: img.filename })))
        console.debug(`[quick-qa] pending images id=${itemID} turn=${userTurnID} count=${images.length}`)
      }

      const dir = qaRoot() || input.anchor.directory
      console.debug(
        `[quick-qa] ask start id=${itemID} session=${input.anchor.sessionID} turn=${input.anchor.turnID} role=${input.anchor.role} dir=${dir} first=${isFirstTurn ? 1 : 0}`,
      )

      try {
        const client = globalSDK.createClient({ directory: dir, throwOnError: true })
        const idx = saved.items.findIndex((item) => item.id === itemID)
        if (idx < 0) return undefined
        let qaSessionID = saved.items[idx].qaSessionID
        const activeChannel = saved.items[idx].qaChannel ?? input.channel

        if (!qaSessionID) {
          const title = `Quick Q&A: ${quickQATitle(saved.items[idx], 48)}`
          const createChannel = activeChannel
            ? {
                kind: activeChannel.kind ?? ("acp" as const),
                advisor: activeChannel.advisor,
                ...(activeChannel.model ? { model: activeChannel.model } : {}),
                ...(activeChannel.mode ? { mode: activeChannel.mode } : {}),
              }
            : undefined
          const res = await client.session.create({
            title,
            ...(createChannel ? { channel: createChannel as NonNullable<Session["channel"]> } : {}),
          })
          qaSessionID = res.data?.id
          if (!qaSessionID) throw new Error("Failed to create quick Q&A session")
          batch(() => {
            const currentIdx = saved.items.findIndex((item) => item.id === itemID)
            if (currentIdx >= 0) {
              setSaved("items", currentIdx, "qaSessionID", qaSessionID)
              setSaved("items", currentIdx, "qaDirectory", dir)
              if (createChannel) setSaved("items", currentIdx, "qaChannel", createChannel)
            }
          })
          console.debug(
            `[quick-qa] session created id=${itemID} qaSession=${qaSessionID} channel=${createChannel ? `${createChannel.kind}:${createChannel.advisor}` : "opencode"}`,
          )
        }

        const latestItem = unwrap(saved.items).find((entry) => entry.id === itemID)
        if (latestItem) void persistItemToBackend(latestItem)

        const store = qaData()
        const connected = new Set(store?.provider.connected ?? [])
        let model =
          (validModel(store, input.model) ? input.model : undefined) ??
          (validModel(store, input.sessionModel) ? input.sessionModel : undefined)
        if (!model) {
          const assistantSetting = settings.assistant.model()
          if (
            assistantSetting &&
            assistantSetting !== "disabled" &&
            assistantSetting !== "auto" &&
            validModel(store, assistantSetting)
          ) {
            model = assistantSetting
          }
        }
        if (!model) {
          model = pickFallbackModel(store?.provider, connected) ?? input.model ?? input.sessionModel
        }
        const agent = pickAgent(store, input.agent ?? input.sessionAgent)

        const promptBody = isFirstTurn ? buildQuickQAPrompt(input.anchor, question) : question
        const draft = input.prompt
        const requestParts = draft?.length
          ? (() => {
              const trimmed = promptText(draft).trim()
              const leading = quickPromptText(draft).length - quickPromptText(draft).trimStart().length
              const offset = Math.max(0, promptBody.length - trimmed.length - leading)
              return buildRequestParts({
                prompt: draft.map((part) =>
                  part.type === "image" ? part : { ...part, start: part.start + offset, end: part.end + offset },
                ),
                images,
                context: [],
                text: promptBody,
                messageID: userTurnID,
                sessionID: qaSessionID,
                sessionDirectory: input.anchor.directory || dir,
              }).requestParts
            })()
          : [{ type: "text" as const, text: promptBody }]

        console.debug(
          `[quick-qa] promptAsync id=${itemID} qaSession=${qaSessionID} channel=${activeChannel ? `${activeChannel.kind ?? "acp"}:${activeChannel.advisor}` : "opencode"} agent=${activeChannel ? "channel-default" : agent} model=${activeChannel ? (activeChannel.model ?? "channel-default") : model ? `${model.providerID}/${model.modelID}` : "default"} variant=${input.variant ?? "default"} parts=${requestParts.map((p) => p.type).join(",")}`,
        )

        await client.session.promptAsync({
          sessionID: qaSessionID,
          messageID: userTurnID,
          ...(!activeChannel
            ? {
                agent,
                ...(model ? { model } : {}),
                ...(input.variant ? { variant: input.variant } : {}),
              }
            : {}),
          parts: requestParts,
        })
        console.debug(`[quick-qa] promptAsync accepted id=${itemID} qaSession=${qaSessionID}`)
        return saved.items.find((item) => item.id === itemID)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        console.error(`[quick-qa] ask failed id=${itemID} error=${msg}`)
        setRuntime("error", itemID, msg)
        return saved.items.find((item) => item.id === itemID)
      } finally {
        setRuntime("sending", itemID, false)
      }
    }

    const stop = async (itemID: string) => {
      const item = saved.items.find((entry) => entry.id === itemID)
      if (!item?.qaSessionID) return
      const dir = item.qaDirectory || qaRoot() || item.anchor.directory
      console.debug(`[quick-qa] abort id=${itemID} qaSession=${item.qaSessionID}`)
      try {
        const client = globalSDK.createClient({ directory: dir, throwOnError: true })
        await client.session.abort({ sessionID: item.qaSessionID })
      } catch (err) {
        console.warn(`[quick-qa] abort failed id=${itemID} error=${String(err)}`)
      }
    }

    const remove = (itemID: string) => {
      const existing = upsertTimers.get(itemID)
      if (existing) {
        clearTimeout(existing)
        upsertTimers.delete(itemID)
      }
      const next = saved.items.filter((item) => item.id !== itemID)
      if (next.length === saved.items.length) return
      for (const turn of saved.items.find((item) => item.id === itemID)?.turns ?? []) {
        setRuntime("pendingImages", turn.id, undefined)
      }
      console.debug(`[quick-qa] remove id=${itemID} remaining=${next.length}`)
      setSaved("items", next)
      void deleteItemFromBackend(itemID)
    }

    const byId = (itemID: string | undefined) => (itemID ? saved.items.find((item) => item.id === itemID) : undefined)

    const forSession = (sessionID: string | undefined) =>
      sessionID ? saved.items.filter((item) => item.anchor.sessionID === sessionID) : []

    const forBubble = (
      sessionID: string,
      turnID: string | undefined,
      role: "user" | "assistant" | undefined,
      messageID?: string,
    ) => matchQuickQAForBubble(saved.items, sessionID, turnID, role, messageID)

    const requestOpen = (itemID: string) => {
      console.debug(`[quick-qa] requestOpen id=${itemID}`)
      setPendingOpenID(itemID)
    }

    const consumeOpen = (sessionID: string | undefined): QuickQAItem | undefined => {
      const id = pendingOpenID()
      if (!id || !sessionID) return undefined
      const item = saved.items.find((entry) => entry.id === id && entry.anchor.sessionID === sessionID)
      if (!item) return undefined
      setPendingOpenID(undefined)
      return item
    }

    return {
      ready,
      items: () => saved.items,
      byId,
      forSession,
      forBubble,
      ensureLoaded,
      ask,
      stop,
      remove,
      isBusy,
      streamingText,
      turnImages,
      loadHistory,
      qaDirectory: directoryFor,
      qaStore: storeFor,
      permissions,
      questions,
      error: (itemID: string | undefined) => (itemID ? runtime.error[itemID] : undefined),
      requestOpen,
      consumeOpen,
      agents: () => qaData()?.agent ?? [],
      commands: () => qaData()?.command ?? [],
      providers: () => qaData()?.provider,
    }
  },
})
