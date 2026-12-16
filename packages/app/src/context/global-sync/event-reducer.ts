import { Binary } from "@opencode-ai/core/util/binary"
import { produce, reconcile, type SetStoreFunction, type Store } from "solid-js/store"
import type {
  SnapshotFileDiff as FileDiff,
  Config,
  Message,
  Part,
  PermissionRequest,
  Project,
  QuestionRequest,
  Session,
  Todo,
} from "@opencode-ai/sdk/v2/client"
import type { State, VcsCache } from "./types"
import { dropSessionCaches } from "./session-cache"
import { publishSessionLifecycle } from "./session-lifecycle"
import { bumpSessionStatusRevision, isNewerSessionStatus, sessionStatusEvent } from "./session-status-refresh"

const SKIP_PARTS = new Set(["patch", "step-start", "step-finish"])

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

export function applyGlobalEvent(input: {
  event: { type: string; properties?: unknown }
  project: Project[]
  setGlobalProject: (next: Project[] | ((draft: Project[]) => void)) => void
  setGlobalConfig: (next: Config) => void
  refresh: () => void
}) {
  if (input.event.type === "global.disposed" || input.event.type === "server.connected") {
    input.refresh()
    return
  }

  if (input.event.type === "global.config.updated") {
    input.setGlobalConfig(input.event.properties as Config)
    return
  }

  if (input.event.type !== "project.updated") return
  const properties = input.event.properties as Project
  const result = Binary.search(input.project, properties.id, (s) => s.id)
  console.debug(
    `[global-sync] project.updated id=${properties.id} worktree=${properties.worktree} found=${result.found} updated=${properties.time?.updated ?? "none"}`,
  )
  if (result.found) {
    input.setGlobalProject((draft) => {
      draft[result.index] = { ...draft[result.index], ...properties }
    })
    return
  }
  input.setGlobalProject((draft) => {
    draft.splice(result.index, 0, properties)
  })
}

function cleanupSessionCaches(
  setStore: SetStoreFunction<State>,
  sessionID: string,
  setSessionTodo?: (sessionID: string, todos: Todo[] | undefined) => void,
) {
  if (!sessionID) return
  setSessionTodo?.(sessionID, undefined)
  setStore(
    produce((draft) => {
      dropSessionCaches(draft, [sessionID])
    }),
  )
}

export function cleanupDroppedSessionCaches(
  store: Store<State>,
  setStore: SetStoreFunction<State>,
  next: Session[],
  setSessionTodo?: (sessionID: string, todos: Todo[] | undefined) => void,
  protectedIDs?: ReadonlySet<string>,
) {
  const keep = new Set(next.map((item) => item.id))
  const candidates = [
    ...Object.keys(store.message),
    ...Object.keys(store.session_diff),
    ...Object.keys(store.todo),
    ...Object.keys(store.permission),
    ...Object.keys(store.question),
    ...Object.keys(store.session_status),
    ...Object.keys(store.session_history ?? {}),
    ...Object.values(store.part)
      .map((parts) => parts?.find((part) => !!part?.sessionID)?.sessionID)
      .filter((sessionID): sessionID is string => !!sessionID),
  ].filter((sessionID, index, list) => !keep.has(sessionID) && list.indexOf(sessionID) === index)
  const skipped = candidates.filter((sessionID) => protectedIDs?.has(sessionID))
  if (skipped.length > 0) {
    console.debug(`[global-sync] cleanup skip protected sessions=${skipped.join(",")}`)
  }
  const stale = candidates.filter((sessionID) => !protectedIDs?.has(sessionID))
  if (stale.length === 0) return []
  for (const sessionID of stale) {
    setSessionTodo?.(sessionID, undefined)
  }
  setStore(
    produce((draft) => {
      dropSessionCaches(draft, stale)
    }),
  )
  return stale
}

export function applyDirectoryEvent(input: {
  event: { type: string; properties?: unknown }
  store: Store<State>
  setStore: SetStoreFunction<State>
  push: (directory: string) => void
  directory: string
  directoryKey?: string
  loadLsp: () => void
  vcsCache?: VcsCache
  setSessionTodo?: (sessionID: string, todos: Todo[] | undefined) => void
}) {
  const event = input.event
  switch (event.type) {
    case "session.revoked": {
      const { sessionID } = event.properties as { sessionID: string }
      const cached = input.store.session.find((session) => session.id === sessionID)
      if (cached) publishSessionLifecycle({ type: "deleted", directory: input.directory, session: cached })
      input.setStore("session", (sessions) => sessions.filter((session) => session.id !== sessionID))
      if (cached && !cached.parentID) input.setStore("sessionTotal", (value) => Math.max(0, value - 1))
      cleanupSessionCaches(input.setStore, sessionID, input.setSessionTodo)
      break
    }
    case "server.instance.disposed": {
      input.setStore(
        produce((draft) => {
          draft.permission = {}
          draft.question = {}
        }),
      )
      input.push(input.directory)
      return
    }
    case "session.created": {
      const info = (event.properties as { info: Session }).info
      const result = Binary.search(input.store.session, info.id, (s) => s.id)
      if (result.found) {
        input.setStore("session", result.index, reconcile(info))
        break
      }
      const next = input.store.session.slice()
      next.splice(result.index, 0, info)
      // Session cache is now independent from sidebar pagination; do not trim
      // here or realtime events can reintroduce view-limit races.
      input.setStore("session", reconcile(next, { key: "id" }))
      if (!info.parentID) input.setStore("sessionTotal", (value) => value + 1)
      break
    }
    case "session.updated": {
      const info = (event.properties as { info: Session }).info
      const result = Binary.search(input.store.session, info.id, (s) => s.id)
      if (result.found && input.store.session[result.index].time.updated > info.time.updated) {
        console.debug(`[session-history] sid=${info.id} stage=stale-session-event-ignored`)
        break
      }
      if (info.time.archived) {
        publishSessionLifecycle({ type: "archived", directory: input.directory, session: info })
        const removed = result.found
        if (result.found) {
          input.setStore(
            "session",
            produce((draft) => {
              draft.splice(result.index, 1)
            }),
          )
        }
        cleanupSessionCaches(input.setStore, info.id, input.setSessionTodo)
        if (info.parentID) break
        if (!removed) break
        input.setStore("sessionTotal", (value) => Math.max(0, value - 1))
        break
      }
      if (!result.found) publishSessionLifecycle({ type: "restored", directory: input.directory, session: info })
      if (result.found) {
        input.setStore("session", result.index, reconcile(info))
        break
      }
      const next = input.store.session.slice()
      next.splice(result.index, 0, info)
      // Keep all known sessions in cache; sidebar components decide how many
      // sorted rows to display.
      input.setStore("session", reconcile(next, { key: "id" }))
      if (!info.parentID) input.setStore("sessionTotal", (value) => value + 1)
      break
    }
    case "session.deleted": {
      const info = (event.properties as { info: Session }).info
      publishSessionLifecycle({ type: "deleted", directory: input.directory, session: info })
      const result = Binary.search(input.store.session, info.id, (s) => s.id)
      const removed = result.found
      if (removed) {
        input.setStore(
          "session",
          produce((draft) => {
            draft.splice(result.index, 1)
          }),
        )
      }
      cleanupSessionCaches(input.setStore, info.id, input.setSessionTodo)
      if (info.parentID) break
      if (!removed) break
      input.setStore("sessionTotal", (value) => Math.max(0, value - 1))
      break
    }
    case "session.diff": {
      const props = event.properties as { sessionID: string; diff: FileDiff[] }
      input.setStore("session_diff", props.sessionID, reconcile(props.diff, { key: "file" }))
      break
    }
    case "todo.updated": {
      const props = event.properties as { sessionID: string; todos: Todo[] }
      input.setStore("todo", props.sessionID, reconcile(props.todos, { key: "id" }))
      input.setSessionTodo?.(props.sessionID, props.todos)
      break
    }
    case "session.status":
    case "session.idle": {
      const update = sessionStatusEvent(event)
      if (!update || (event.type === "session.idle" && !update.status.execution)) break
      const { sessionID, status } = update
      const current = input.store.session_status[sessionID]
      const accepted = isNewerSessionStatus(current, status)
      console.debug(
        `[global-sync] status event directory=${input.directory} session=${sessionID} type=${status.type} revision=${status.execution?.revision ?? "legacy"} currentRevision=${current?.execution?.revision ?? "legacy"} accepted=${accepted}`,
      )
      if (!accepted) break
      bumpSessionStatusRevision(input.directoryKey ?? input.directory, sessionID)
      input.setStore("session_status", sessionID, reconcile(status))
      break
    }
    case "message.updated": {
      const info = (event.properties as { info: Message }).info
      const messages = input.store.message[info.sessionID]
      if (!messages) {
        input.setStore("message", info.sessionID, [info])
        break
      }
      const result = Binary.search(messages, info.id, (m) => m.id)
      if (result.found) {
        input.setStore("message", info.sessionID, result.index, reconcile(info))
        break
      }
      input.setStore(
        "message",
        info.sessionID,
        produce((draft) => {
          draft.splice(result.index, 0, info)
        }),
      )
      break
    }
    case "message.list.updated": {
      const props = event.properties as { sessionID: string; messages?: Array<{ info?: Message; parts?: Part[] }> }
      if (!props.sessionID) break
      const rows = Array.isArray(props.messages) ? props.messages : []
      const messages = rows
        .map((item) => item.info)
        .filter((info): info is Message => !!info?.id)
        .sort((a, b) => cmp(a.id, b.id))

      input.setStore(
        produce((draft) => {
          for (const messageID of Object.keys(draft.part)) {
            const parts = draft.part[messageID]
            if (parts?.some((part) => part.sessionID === props.sessionID)) delete draft.part[messageID]
          }
          draft.message[props.sessionID] = messages
          for (const row of rows) {
            if (!row.info?.id) continue
            const parts = (row.parts ?? [])
              .filter((part) => !!part?.id && !SKIP_PARTS.has(part.type))
              .sort((a, b) => cmp(a.id, b.id))
            if (parts.length > 0) draft.part[row.info.id] = parts
          }
        }),
      )
      break
    }
    case "message.removed": {
      const props = event.properties as { sessionID: string; messageID: string }
      input.setStore(
        produce((draft) => {
          const messages = draft.message[props.sessionID]
          if (messages) {
            const result = Binary.search(messages, props.messageID, (m) => m.id)
            if (result.found) messages.splice(result.index, 1)
          }
          delete draft.part[props.messageID]
        }),
      )
      break
    }
    case "message.part.updated": {
      const part = (event.properties as { part: Part }).part
      if (SKIP_PARTS.has(part.type)) break
      const parts = input.store.part[part.messageID]
      if (!parts) {
        input.setStore("part", part.messageID, [part])
        break
      }
      const result = Binary.search(parts, part.id, (p) => p.id)
      if (part.type === "text") {
        const item = result.found ? parts[result.index] : undefined
        const prev = item?.type === "text" ? (item.text ?? "") : ""
        const next = part.text ?? ""
        if (next.length < prev.length) {
          console.warn("[sync] text rollback", {
            msg: part.messageID,
            part: part.id,
            prev: prev.length,
            next: next.length,
            prevTail: prev.slice(-40),
            nextTail: next.slice(-40),
          })
        }
      }
      if (result.found) {
        input.setStore("part", part.messageID, result.index, reconcile(part))
        break
      }
      input.setStore(
        "part",
        part.messageID,
        produce((draft) => {
          draft.splice(result.index, 0, part)
        }),
      )
      break
    }
    case "message.part.removed": {
      const props = event.properties as { messageID: string; partID: string }
      const parts = input.store.part[props.messageID]
      if (!parts) break
      const result = Binary.search(parts, props.partID, (p) => p.id)
      if (result.found) {
        input.setStore(
          produce((draft) => {
            const list = draft.part[props.messageID]
            if (!list) return
            const next = Binary.search(list, props.partID, (p) => p.id)
            if (!next.found) return
            list.splice(next.index, 1)
            if (list.length === 0) delete draft.part[props.messageID]
          }),
        )
      }
      break
    }
    case "message.part.delta": {
      const props = event.properties as {
        sessionID?: string
        messageID: string
        partID: string
        field: string
        delta: string
        offset?: number
      }
      const parts = input.store.part[props.messageID]
      if (!parts) {
        console.warn("[sync] delta without parts", {
          msg: props.messageID,
          part: props.partID,
          field: props.field,
          len: props.delta.length,
          tail: props.delta.slice(-40),
        })
        break
      }
      const result = Binary.search(parts, props.partID, (p) => p.id)
      if (!result.found) {
        console.warn("[sync] delta without target", {
          msg: props.messageID,
          part: props.partID,
          field: props.field,
          len: props.delta.length,
          tail: props.delta.slice(-40),
        })
        break
      }
      input.setStore(
        "part",
        props.messageID,
        produce((draft) => {
          const part = draft[result.index]
          const field = props.field as keyof typeof part
          const existing = part[field] as string | undefined
          const text = existing ?? ""
          const offset = props.offset
          // A freshly fetched snapshot may already contain queued SSE deltas.
          // Append only the portion beyond its current UTF-16 text length.
          if (offset !== undefined && offset >= 0 && offset <= text.length) {
            const skip = text.length - offset
            if (skip > 0)
              console.debug(
                `[sync] snapshot delta overlap msg=${props.messageID} part=${props.partID} offset=${offset} text=${text.length} skip=${Math.min(skip, props.delta.length)}`,
              )
            ;(part[field] as string) = text + props.delta.slice(skip)
            return
          }
          if (offset !== undefined && offset > text.length) {
            console.warn(
              `[sync] delta gap msg=${props.messageID} part=${props.partID} offset=${offset} text=${text.length}`,
            )
          }
          ;(part[field] as string) = text + props.delta
        }),
      )
      break
    }
    case "vcs.branch.updated": {
      const props = event.properties as { branch?: string }
      if (input.store.vcs?.branch === props.branch) break
      const next = {
        ...(input.store.vcs ?? {}),
        branch: props.branch,
      }
      input.setStore("vcs", next)
      if (input.vcsCache) input.vcsCache.setStore("value", next)
      break
    }
    case "permission.asked": {
      const permission = event.properties as PermissionRequest
      const permissions = input.store.permission[permission.sessionID]
      console.debug(
        `[permission-sync] event asked session=${permission.sessionID} request=${permission.id} existing=${permissions?.length ?? 0}`,
      )
      if (!permissions) {
        input.setStore("permission", permission.sessionID, [permission])
        console.debug(
          `[permission-sync] event asked inserted session=${permission.sessionID} request=${permission.id} index=0`,
        )
        break
      }
      const result = Binary.search(permissions, permission.id, (p) => p.id)
      if (result.found) {
        input.setStore("permission", permission.sessionID, result.index, reconcile(permission))
        console.debug(
          `[permission-sync] event asked updated session=${permission.sessionID} request=${permission.id} index=${result.index}`,
        )
        break
      }
      input.setStore(
        "permission",
        permission.sessionID,
        produce((draft) => {
          draft.splice(result.index, 0, permission)
        }),
      )
      console.debug(
        `[permission-sync] event asked inserted session=${permission.sessionID} request=${permission.id} index=${result.index}`,
      )
      break
    }
    case "permission.replied": {
      const props = event.properties as { sessionID: string; requestID: string }
      const permissions = input.store.permission[props.sessionID]
      console.debug(
        `[permission-sync] event replied session=${props.sessionID} request=${props.requestID} existing=${permissions?.length ?? 0}`,
      )
      if (!permissions) {
        console.debug(`[permission-sync] event replied skipped session=${props.sessionID} request=${props.requestID}`)
        break
      }
      const result = Binary.search(permissions, props.requestID, (p) => p.id)
      if (!result.found) {
        console.debug(`[permission-sync] event replied missing session=${props.sessionID} request=${props.requestID}`)
        break
      }
      if (permissions.length === 1) {
        input.setStore(
          "permission",
          produce((draft) => {
            delete draft[props.sessionID]
          }),
        )
        console.debug(
          `[permission-sync] event replied removed session=${props.sessionID} request=${props.requestID} remaining=0`,
        )
        break
      }
      input.setStore(
        "permission",
        props.sessionID,
        produce((draft) => {
          draft.splice(result.index, 1)
        }),
      )
      console.debug(
        `[permission-sync] event replied removed session=${props.sessionID} request=${props.requestID} remaining=${permissions.length}`,
      )
      break
    }
    case "question.asked":
    case "question.updated": {
      const question = event.properties as QuestionRequest
      const questions = input.store.question[question.sessionID]
      if (!questions) {
        input.setStore("question", question.sessionID, [question])
        break
      }
      const result = Binary.search(questions, question.id, (q) => q.id)
      if (result.found) {
        input.setStore("question", question.sessionID, result.index, reconcile(question))
        break
      }
      input.setStore(
        "question",
        question.sessionID,
        produce((draft) => {
          draft.splice(result.index, 0, question)
        }),
      )
      break
    }
    case "question.replied":
    case "question.rejected": {
      const props = event.properties as { sessionID: string; requestID: string; answers?: unknown[] }
      const questions = input.store.question[props.sessionID]
      if (!questions) break
      const result = Binary.search(questions, props.requestID, (q) => q.id)
      if (!result.found) break
      if (questions.length === 1) {
        input.setStore(
          "question",
          produce((draft) => {
            delete draft[props.sessionID]
          }),
        )
        break
      }
      input.setStore(
        "question",
        props.sessionID,
        produce((draft) => {
          draft.splice(result.index, 1)
        }),
      )
      break
    }
    case "lsp.updated": {
      input.loadLsp()
      break
    }
  }
}
