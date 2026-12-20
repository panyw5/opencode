import { batch, createEffect, createMemo, createSignal } from "solid-js"
import { createStore } from "solid-js/store"
import { createSimpleContext } from "@opencode-ai/ui/context"
import { working } from "@opencode-ai/ui/session-activity"
import type { ProviderListResponse, Session } from "@opencode-ai/sdk/v2/client"
import { buildRequestParts } from "@/components/prompt-input/build-request-parts"
import { promptText } from "@/components/prompt-input/prompt-text"
import { quickPromptText } from "@/components/quick-assistant/editor-model"
import type { ImageAttachmentPart, Prompt } from "@/context/prompt"
import { useGlobalSDK } from "@/context/global-sdk"
import { useGlobalSync } from "@/context/global-sync"
import type { State } from "@/context/global-sync/types"
import { usePlatform } from "@/context/platform"
import { useSettings } from "@/context/settings"
import { Identifier } from "@/utils/id"
import { Persist, persisted } from "@/utils/persist"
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
    const settings = useSettings()

    const [saved, setSaved, , ready] = persisted<QuickQAState>(
      { ...Persist.global("quick-qa", ["quick-qa.v1"]), migrate: migrateQuickQAState },
      createStore<QuickQAState>({ items: [] }),
    )

    const [runtime, setRuntime] = createStore<{
      sending: Record<string, boolean | undefined>
      error: Record<string, string | undefined>
      pendingUserMsg: Record<string, string | undefined>
    }>({
      sending: {},
      error: {},
      pendingUserMsg: {},
    })

    const [pendingOpenID, setPendingOpenID] = createSignal<string | undefined>()

    const qaRoot = createMemo(() => {
      const base = globalSync.data.path.config
      if (!base) return ""
      const raw = joinPath(base, "quick-assistant")
      return platform.os === "windows" ? raw.replace(/\//g, "\\") : raw
    })

    const childStore = createMemo(() => {
      const dir = qaRoot()
      if (!dir) return undefined
      return globalSync.child(dir)
    })

    const qaData = createMemo(() => childStore()?.[0])

    // Sync live streamed assistant responses from qaData back into persisted turns.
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
          }
        } else {
          setSaved("items", i, "turns", item.turns.length, {
            id: latest.id,
            role: "assistant",
            text,
            createdAt: Date.now(),
          })
          setSaved("items", i, "updatedAt", Date.now())
        }
      }
    })

    const isBusy = (item: QuickQAItem | undefined): boolean => {
      if (!item) return false
      if (runtime.sending[item.id]) return true
      const sid = item.qaSessionID
      const store = qaData()
      if (!sid || !store) return false
      const msgs = store.message[sid] ?? []
      return working(store.session_status[sid], msgs)
    }

    const streamingText = (item: QuickQAItem | undefined): string => {
      if (!item?.qaSessionID) return ""
      const store = qaData()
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
        const createdItem: QuickQAItem = {
          id: targetID,
          anchor: input.anchor,
          turns: [{ id: userTurnID, role: "user", text: question, createdAt: now }],
          createdAt: now,
          updatedAt: now,
        }
        setSaved("items", saved.items.length, createdItem)
      }

      const itemID = targetID
      setRuntime("sending", itemID, true)
      setRuntime("error", itemID, undefined)
      setRuntime("pendingUserMsg", itemID, userTurnID)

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
              const images = draft.filter((part): part is ImageAttachmentPart => part.type === "image")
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
      const next = saved.items.filter((item) => item.id !== itemID)
      if (next.length === saved.items.length) return
      console.debug(`[quick-qa] remove id=${itemID} remaining=${next.length}`)
      setSaved("items", next)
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
      ask,
      stop,
      remove,
      isBusy,
      streamingText,
      error: (itemID: string | undefined) => (itemID ? runtime.error[itemID] : undefined),
      requestOpen,
      consumeOpen,
      agents: () => qaData()?.agent ?? [],
      commands: () => qaData()?.command ?? [],
      providers: () => qaData()?.provider,
    }
  },
})
