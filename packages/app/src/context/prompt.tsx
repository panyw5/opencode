import { createSimpleContext } from "@opencode-ai/ui/context"
import { checksum } from "@opencode-ai/core/util/encode"
import { useParams } from "@solidjs/router"
import { batch, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { useSessionGraph } from "./session-graph"
import { createStore, type SetStoreFunction } from "solid-js/store"
import type { FileSelection } from "@/context/file"
import { draftImageCodec } from "./prompt-draft-images"
import { Persist, persisted } from "@/utils/persist"
import { decode64 } from "@/utils/base64"
import { Path } from "@opencode-ai/core/util/path"
import { ServerConnection, useServer } from "@/context/server"
import { useGlobalSDK } from "./global-sdk"
import { domainFromDirectory } from "@/pages/layout/extra-agents"
import { createCommentSession } from "./comment-session"
import { createSessionRegistry, type SessionAddress } from "./session-runtime"
import { usePlatform } from "@/context/platform"
import { workspacePathContext } from "@/pages/layout/helpers"
import { createEmptyPrompt, DEFAULT_PROMPT } from "./prompt-default"
import { createSessionQueue, type RecoveredPrompt } from "./session-queue"
import { createSessionOutbox } from "./session-outbox"
import { createSessionTransport } from "./session-transport"
import { promptLength } from "@/components/prompt-input/history"
export { createEmptyPrompt, DEFAULT_PROMPT } from "./prompt-default"

interface PartBase {
  content: string
  start: number
  end: number
}

export interface TextPart extends PartBase {
  type: "text"
}

export interface FileAttachmentPart extends PartBase {
  type: "file"
  path: string
  selection?: FileSelection
}

export interface AgentPart extends PartBase {
  type: "agent"
  name: string
}

export interface ImPart extends PartBase {
  type: "im"
  channelName?: string
  platform?: string
  botName?: string
}

export interface SkillPart extends PartBase {
  type: "skill"
  name: string
}

export interface SessionPart extends PartBase {
  type: "session"
  reference: SessionContextItem
}

export interface ImageAttachmentPart {
  type: "image"
  id: string
  filename: string
  mime: string
  dataUrl: string
}

export type ContentPart =
  | TextPart
  | FileAttachmentPart
  | AgentPart
  | ImPart
  | SkillPart
  | SessionPart
  | ImageAttachmentPart
export type Prompt = ContentPart[]

export type FileContextItem = {
  type: "file"
  path: string
  selection?: FileSelection
  comment?: string
  commentID?: string
  commentOrigin?: "review" | "file"
  preview?: string
}

export type SessionContextItem = {
  type: "session"
  sessionID: string
  directory: string
  title: string
  updatedAt: number
  summary: string
}

export type ContextItem = FileContextItem | SessionContextItem

function isSelectionEqual(a?: FileSelection, b?: FileSelection) {
  if (!a && !b) return true
  if (!a || !b) return false
  return (
    a.startLine === b.startLine && a.startChar === b.startChar && a.endLine === b.endLine && a.endChar === b.endChar
  )
}

function isPartEqual(partA: ContentPart, partB: ContentPart) {
  switch (partA.type) {
    case "text":
      return partB.type === "text" && partA.content === partB.content
    case "file":
      return partB.type === "file" && partA.path === partB.path && isSelectionEqual(partA.selection, partB.selection)
    case "agent":
      return partB.type === "agent" && partA.name === partB.name
    case "im":
      return (
        partB.type === "im" &&
        partA.channelName === partB.channelName &&
        partA.platform === partB.platform &&
        partA.botName === partB.botName
      )
    case "skill":
      return partB.type === "skill" && partA.name === partB.name
    case "session":
      return (
        partB.type === "session" &&
        partA.content === partB.content &&
        JSON.stringify(partA.reference) === JSON.stringify(partB.reference)
      )
    case "image":
      return partB.type === "image" && partA.id === partB.id
  }
}

export function isPromptEqual(promptA: Prompt, promptB: Prompt): boolean {
  if (promptA.length !== promptB.length) return false
  for (let i = 0; i < promptA.length; i++) {
    if (!isPartEqual(promptA[i], promptB[i])) return false
  }
  return true
}

function cloneSelection(selection?: FileSelection) {
  if (!selection) return undefined
  return { ...selection }
}

function clonePart(part: ContentPart): ContentPart {
  if (part.type === "text") return { ...part }
  if (part.type === "image") return { ...part }
  if (part.type === "agent") return { ...part }
  if (part.type === "im") return { ...part }
  if (part.type === "skill") return { ...part }
  if (part.type === "session") return { ...part, reference: { ...part.reference } }
  return {
    ...part,
    selection: cloneSelection(part.selection),
  }
}

function clonePrompt(prompt: Prompt): Prompt {
  return prompt.map(clonePart)
}

function contextItemKey(item: ContextItem) {
  if (item.type === "session") return `session:${item.directory}:${item.sessionID}`
  const start = item.selection?.startLine
  const end = item.selection?.endLine
  const key = `${item.type}:${item.path}:${start}:${end}`

  if (item.commentID) {
    return `${key}:c=${item.commentID}`
  }

  const comment = item.comment?.trim()
  if (!comment) return key
  const digest = checksum(comment) ?? comment
  return `${key}:c=${digest.slice(0, 8)}`
}

function isCommentItem(item: ContextItem | (ContextItem & { key: string })) {
  return item.type === "file" && !!item.comment?.trim()
}

const MAX_PROMPT_SESSIONS = 20

const decodeRouteDirectory = (value: string | undefined) => decode64(value) ?? value ?? ""

type Scope = {
  dir: string
  id?: string
  kind?: SessionAddress["kind"]
}

export function createPromptSession(
  dir: string,
  id: string | undefined,
  context: ReturnType<typeof workspacePathContext>,
  comments: ReturnType<typeof createCommentSession>,
) {
  const legacy = `${dir}/prompt${id ? "/" + id : ""}.v2`

  const target = Persist.scoped(dir, id, "prompt", [legacy], context)
  const images = usePlatform().draftImages
  const [store, write, _, ready] = persisted(
    target,
    createStore<{
      prompt: Prompt
      recovery: RecoveredPrompt[]
      cursor?: number
      context: {
        items: (ContextItem & { key: string })[]
      }
    }>({
      prompt: createEmptyPrompt(),
      recovery: [],
      cursor: undefined,
      context: {
        items: [],
      },
    }),
    images && draftImageCodec(images, JSON.stringify([target.storage, target.key])),
  )
  const [queueRecoveryRevision, setQueueRecoveryRevision] = createSignal(0)
  let revision = 0
  const setStore = ((...args: unknown[]) => {
    revision++
    ;(write as (...args: unknown[]) => void)(...args)
  }) as typeof write
  return {
    ready,
    checkpoint: ready.checkpoint,
    revision: () => revision,
    recovery: () => store.recovery,
    saveRecovery(items: RecoveredPrompt[]) {
      write("recovery", items)
      return ready.checkpoint()
    },
    queueRecoveryRevision,
    restoreQueued({ parts, items, id, comments: saved }: RecoveredPrompt) {
      batch(() => {
        if (saved?.length) comments.restore(saved)
        setStore({
          prompt: clonePrompt(parts),
          cursor: promptLength(parts),
          context: { items: items.map((item) => ({ ...item, key: contextItemKey(item) })) },
          recovery: store.recovery.filter((item) => item.id !== id),
        })
        setQueueRecoveryRevision((revision) => revision + 1)
      })
    },
    current: () => store.prompt,
    cursor: () => store.cursor,
    dirty: () => !isPromptEqual(store.prompt, DEFAULT_PROMPT),
    context: {
      items: () => store.context.items,
      add(item: ContextItem) {
        const key = contextItemKey(item)
        if (store.context.items.find((x) => x.key === key)) return
        setStore("context", "items", (items) => [...items, { key, ...item }])
      },
      remove(key: string) {
        setStore("context", "items", (items) => items.filter((x) => x.key !== key))
      },
      removeComment(path: string, commentID: string) {
        setStore("context", "items", (items) =>
          items.filter((item) => !(item.type === "file" && item.path === path && item.commentID === commentID)),
        )
      },
      updateComment(path: string, commentID: string, next: Partial<FileContextItem> & { comment?: string }) {
        setStore("context", "items", (items) =>
          items.map((item) => {
            if (item.type !== "file" || item.path !== path || item.commentID !== commentID) return item
            const value = { ...item, ...next }
            return { ...value, key: contextItemKey(value) }
          }),
        )
      },
      replaceComments(items: FileContextItem[]) {
        setStore("context", "items", (current) => [
          ...current.filter((item) => !isCommentItem(item)),
          ...items.map((item) => ({ ...item, key: contextItemKey(item) })),
        ])
      },
    },
    set(prompt: Prompt, cursorPosition?: number) {
      const next = clonePrompt(prompt)
      if (cursorPosition === undefined) return setStore("prompt", next)
      setStore({ prompt: next, cursor: cursorPosition })
    },
    reset() {
      setStore({ prompt: createEmptyPrompt(), cursor: 0 })
    },
  }
}

export const { use: usePrompt, provider: PromptProvider } = createSimpleContext({
  name: "Prompt",
  gate: false,
  init: () => {
    const params = useParams()
    const sdk = useGlobalSDK()
    const server = useServer()
    const platform = usePlatform()
    const pathContext = (directory: string, local: boolean) =>
      workspacePathContext({ os: platform.os, isLocal: local, directory })
    const address = (dir: string, id?: string, kind?: Scope["kind"], origin?: SessionAddress): SessionAddress => {
      const connection = origin ? undefined : server.currentFor(domainFromDirectory(dir))
      const local = origin?.local ?? !!server.isLocal()
      return {
        server: origin?.server ?? (connection ? ServerConnection.key(connection) : "offline"),
        local,
        workspace: Path.identity(dir, pathContext(dir, local)),
        kind: kind ?? (id?.startsWith("draft_") ? "draft" : id ? "session" : "workspace"),
        id,
      }
    }
    const acquire = createSessionRegistry(MAX_PROMPT_SESSIONS, (owner, retain) => {
      const context = pathContext(owner.workspace, !!owner.local)
      // Preserve the installed local desktop's original storage keys.
      const id = owner.server === "sidecar" ? owner.id : `${checksum(owner.server)}:${owner.kind}:${owner.id ?? ""}`
      const comments = createCommentSession(owner.workspace, id, context)
      const composer = createPromptSession(owner.workspace, id, context, comments)
      const queue = createSessionQueue(composer, retain)
      const outbox = createSessionOutbox(retain)
      const runtime = createMemo(() => {
        const domain = domainFromDirectory(owner.workspace)
        return server.currentFor(domain) && sdk.forDomain(domain)
      })
      const transport = createMemo(() => {
        runtime()
        return createSessionTransport()
      })
      return { owner, composer, comments, queue, outbox, retain, runtime, transport }
    }, async ({ composer, comments }) => {
      await Promise.all([composer.checkpoint(), comments.ready.checkpoint()])
    })
    const active = createMemo(() => {
      const entry = acquire(address(decodeRouteDirectory(params.dir), params.id ?? params.draftID,
        params.id ? "session" : params.draftID ? "draft" : "workspace"))
      onCleanup(entry.release)
      return entry.value
    })
    const session = () => active().composer
    const visit = createMemo(() => {
      const instance = active()
      return { instance, runtime: instance.runtime(), domain: domainFromDirectory(instance.owner.workspace) }
    })
    let alive = true
    onCleanup(() => (alive = false))
    const graph = useSessionGraph()
    createEffect(() => {
      const directory = decodeRouteDirectory(params.dir)
      const id = params.id
      if (!id || !session().ready()) return
      const draft = graph.pendingDraft(directory, id)
      if (!draft) return
      console.debug(`[prompt] applying pending fork draft session=${id} parts=${draft.length}`)
      session().set(draft)
      void graph.draft(directory, id)
    })
    const pick = (scope?: Scope) => {
      if (!scope) return session()
      const entry = acquire(address(decodeRouteDirectory(scope.dir), scope.id, scope.kind))
      queueMicrotask(entry.release)
      return entry.value.composer
    }

    return {
      session: active,
      capture() {
        const origin = visit()
        return {
          ...origin.instance,
          destination(scope: Scope) {
            return acquire(address(decodeRouteDirectory(scope.dir), scope.id, scope.kind, origin.instance.owner))
          },
          visible: () => alive && visit() === origin,
          connected: () => {
            const connection = server.currentFor(origin.domain)
            return alive && !!connection && ServerConnection.key(connection) === origin.instance.owner.server &&
              connection.http.url === origin.runtime?.url && sdk.forDomain(origin.domain) === origin.runtime
          },
        }
      },
      queueRecoveryRevision: () => session().queueRecoveryRevision(),
      ready: () => session().ready(),
      current: () => session().current(),
      cursor: () => session().cursor(),
      dirty: (scope?: Scope) => pick(scope).dirty(),
      context: {
        items: (scope?: Scope) => pick(scope).context.items(),
        add: (item: ContextItem, scope?: Scope) => pick(scope).context.add(item),
        remove: (key: string, scope?: Scope) => pick(scope).context.remove(key),
        removeComment: (path: string, commentID: string, scope?: Scope) =>
          pick(scope).context.removeComment(path, commentID),
        updateComment: (
          path: string,
          commentID: string,
          next: Partial<FileContextItem> & { comment?: string },
          scope?: Scope,
        ) => pick(scope).context.updateComment(path, commentID, next),
        replaceComments: (items: FileContextItem[], scope?: Scope) => pick(scope).context.replaceComments(items),
      },
      set: (prompt: Prompt, cursorPosition?: number, scope?: Scope) => pick(scope).set(prompt, cursorPosition),
      reset: (scope?: Scope) => pick(scope).reset(),
    }
  },
})
