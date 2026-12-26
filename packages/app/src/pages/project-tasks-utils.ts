import type { ProjectTaskDetail, ProjectTaskStatus, RecentProjectTask } from "@opencode-ai/sdk/v2/client"
import { filterTasks } from "./layout/task-search"

export type ProjectTaskFilter = "active" | "all" | ProjectTaskStatus
export type ProjectTaskDocumentKind = "description" | "progress"

export function filterManagedProjectTasks(
  tasks: RecentProjectTask[],
  input: { projectID: string; status: ProjectTaskFilter; query: string; sort: "recent" | "created" },
) {
  const scoped = tasks.filter(
    (task) =>
      (input.projectID === "all" || task.projectID === input.projectID) &&
      (input.status === "all" ||
        (input.status === "active" ? task.status !== "archived" : task.status === input.status)),
  )
  return filterTasks(scoped, input.query, ["title", "projectName", "directory", "id"])
    .slice()
    .sort(
      (a, b) =>
        (input.sort === "recent" ? b.recentAt - a.recentAt : 0) ||
        b.time.created - a.time.created ||
        a.id.localeCompare(b.id),
    )
}

export type ProjectTaskDetailLoadState = {
  detail: ProjectTaskDetail | undefined
  fallbackTitle: string
  document: ProjectTaskDocumentKind
  titleDraft: string
  draft: string
  saved: string
  dirty: boolean
  restoredDraft?: string
}

export type ProjectTaskDetailLoadPatch = {
  detail: ProjectTaskDetail
  titleDraft: string
  draft: string
  saved: string
  dirty: boolean
  preservedDraft: boolean
  preservedTitle: boolean
}

/**
 * Merges a freshly fetched ProjectTaskDetail into local editor state without
 * clobbering unsaved body drafts or edited titles during background refreshes.
 */
export function mergeProjectTaskDetailLoad(
  current: ProjectTaskDetailLoadState,
  incoming: ProjectTaskDetail,
): ProjectTaskDetailLoadPatch {
  const prevTitle = current.detail?.title ?? current.fallbackTitle
  const preservedTitle = current.titleDraft !== prevTitle
  const serverContent = current.document === "progress" ? (incoming.progressContent ?? "") : incoming.description

  if (!current.detail && current.restoredDraft !== undefined) {
    const draft = current.dirty ? current.draft : current.restoredDraft
    const dirty = draft !== serverContent
    return {
      detail: incoming,
      titleDraft: preservedTitle ? current.titleDraft : incoming.title,
      draft,
      saved: serverContent,
      dirty,
      preservedDraft: dirty,
      preservedTitle,
    }
  }

  const hasUnsavedDraft = current.dirty || current.draft !== current.saved
  if (hasUnsavedDraft) {
    return {
      detail: incoming,
      titleDraft: preservedTitle ? current.titleDraft : incoming.title,
      draft: current.draft,
      saved: serverContent,
      dirty: current.draft !== serverContent,
      preservedDraft: true,
      preservedTitle,
    }
  }

  return {
    detail: incoming,
    titleDraft: preservedTitle ? current.titleDraft : incoming.title,
    draft: serverContent,
    saved: serverContent,
    dirty: false,
    preservedDraft: false,
    preservedTitle,
  }
}

export function canLeaveProjectTaskDetail(input: {
  pending: boolean
  loading: boolean
  dirty: boolean
  embedded: boolean
  titleDraft: string
  currentTitle: string
}): "allow" | "save" | "block" {
  if (input.pending) return "block"
  const titleDirty = input.embedded && input.titleDraft.trim() !== input.currentTitle
  if (!input.dirty && !titleDirty) return "allow"
  if (input.loading) return "block"
  return "save"
}

export type ProjectTaskEventClassification =
  | { relevant: false; reason: string }
  | {
      relevant: true
      reason: string
      refreshList: boolean
      detailTaskIDs: string[]
      deletedTaskID?: string
    }

export type SessionMountedTaskLookupResult = {
  found: boolean
  mountedTaskID?: string
}

const normalizeDirectory = (value: string) => value.replaceAll("\\", "/").replace(/\/+$/, "") || value

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function readNonEmptyString(record: unknown, key: string): string | undefined {
  if (!isRecord(record)) return undefined
  const value = record[key]
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function readSessionEventInfo(properties: unknown): { sessionID?: string; mountedTaskID?: string } {
  const info = isRecord(properties) && isRecord(properties.info) ? properties.info : undefined
  const sessionID = readNonEmptyString(info, "id") ?? readNonEmptyString(properties, "sessionID")
  const mountedTaskID = readNonEmptyString(info, "mountedTaskID")
  return { sessionID, mountedTaskID }
}

function uniqueStrings(values: Array<string | undefined>): string[] {
  const out: string[] = []
  for (const value of values) {
    if (!value || out.includes(value)) continue
    out.push(value)
  }
  return out
}

export function createProjectTaskEventTracker(maxEntries = 2000) {
  const sessionToTask = new Map<string, string | null>()

  function setSession(sessionID: string, taskID: string | null) {
    if (sessionToTask.has(sessionID)) sessionToTask.delete(sessionID)
    sessionToTask.set(sessionID, taskID)
    if (sessionToTask.size <= maxEntries) return
    const oldest = sessionToTask.keys().next().value
    if (oldest !== undefined) sessionToTask.delete(oldest)
  }

  return {
    reset() {
      sessionToTask.clear()
    },

    recordDetailSessions(taskID: string, sessionIDs: readonly string[]) {
      const next = new Set(sessionIDs)
      for (const [sessionID, mappedTaskID] of sessionToTask) {
        if (mappedTaskID === taskID && !next.has(sessionID)) {
          sessionToTask.delete(sessionID)
        }
      }
      for (const sessionID of next) {
        if (sessionID) setSession(sessionID, taskID)
      }
    },

    classify(input: {
      eventType: string
      directory: string
      properties: unknown
      tasks: readonly Pick<RecentProjectTask, "id" | "directory" | "sessionCount" | "sessionDirectories">[]
      selectedID: string
      selectedDetailLoaded: boolean
      lookupSessionMountedTask?: (directory: string, sessionID: string) => SessionMountedTaskLookupResult
    }): ProjectTaskEventClassification {
      const { eventType, properties } = input

      if (eventType === "project-task.created") {
        const taskID = readNonEmptyString(properties, "id")
        return {
          relevant: true,
          reason: "project-task.created",
          refreshList: true,
          detailTaskIDs: taskID ? [taskID] : [],
        }
      }

      if (eventType === "project-task.updated") {
        const taskID = readNonEmptyString(properties, "id")
        return {
          relevant: true,
          reason: "project-task.updated",
          refreshList: true,
          detailTaskIDs: taskID ? [taskID] : [],
        }
      }

      if (eventType === "project-task.deleted") {
        const taskID = readNonEmptyString(properties, "taskID")
        if (taskID) {
          for (const [sessionID, mappedTaskID] of sessionToTask) {
            if (mappedTaskID === taskID) sessionToTask.delete(sessionID)
          }
        }
        return {
          relevant: true,
          reason: "project-task.deleted",
          refreshList: true,
          detailTaskIDs: [],
          deletedTaskID: taskID,
        }
      }

      if (eventType === "session.updated") {
        const { sessionID, mountedTaskID } = readSessionEventInfo(properties)
        if (!sessionID) return { relevant: false, reason: "session.updated:missing-session" }
        const previous = sessionToTask.get(sessionID) ?? undefined
        setSession(sessionID, mountedTaskID ?? null)
        const affected = uniqueStrings([previous, mountedTaskID])
        if (affected.length === 0) {
          return { relevant: false, reason: "session.updated:unmounted" }
        }
        return {
          relevant: true,
          reason: previous && previous !== mountedTaskID ? "session.updated:mount-changed" : "session.updated:mounted",
          refreshList: true,
          detailTaskIDs: affected,
        }
      }

      if (eventType === "session.deleted") {
        const { sessionID, mountedTaskID } = readSessionEventInfo(properties)
        const previous = sessionID ? (sessionToTask.get(sessionID) ?? undefined) : undefined
        if (sessionID) sessionToTask.delete(sessionID)
        const affected = uniqueStrings([previous, mountedTaskID])
        if (affected.length === 0) {
          return { relevant: false, reason: "session.deleted:unmounted" }
        }
        return {
          relevant: true,
          reason: "session.deleted:mounted",
          refreshList: true,
          detailTaskIDs: affected,
        }
      }

      if (eventType === "todo.updated") {
        const sessionID = readNonEmptyString(properties, "sessionID")
        if (!sessionID) return { relevant: false, reason: "todo.updated:missing-session" }

        const tracked = sessionToTask.get(sessionID)
        if (typeof tracked === "string") {
          return {
            relevant: true,
            reason: "todo.updated:tracked-mounted",
            refreshList: true,
            detailTaskIDs: [tracked],
          }
        }
        if (tracked === null) {
          return { relevant: false, reason: "todo.updated:tracked-unmounted" }
        }

        const lookedUp = input.lookupSessionMountedTask?.(input.directory, sessionID)
        if (lookedUp?.found) {
          setSession(sessionID, lookedUp.mountedTaskID ?? null)
          if (lookedUp.mountedTaskID) {
            return {
              relevant: true,
              reason: "todo.updated:sync-mounted",
              refreshList: true,
              detailTaskIDs: [lookedUp.mountedTaskID],
            }
          }
          return { relevant: false, reason: "todo.updated:sync-unmounted" }
        }

        const eventDir = input.directory ? normalizeDirectory(input.directory) : ""
        const hasMountedTaskInDirectory =
          eventDir.length > 0 &&
          input.tasks.some(
            (task) =>
              task.sessionCount > 0 &&
              (normalizeDirectory(task.directory) === eventDir ||
                (task.sessionDirectories ?? []).some((dir) => normalizeDirectory(dir) === eventDir)),
          )
        if (!hasMountedTaskInDirectory) {
          return { relevant: false, reason: "todo.updated:no-mounted-tasks-in-dir" }
        }

        return {
          relevant: true,
          reason: "todo.updated:unloaded-dir-candidate",
          refreshList: true,
          detailTaskIDs: [],
        }
      }

      return { relevant: false, reason: "ignored-event-type" }
    },
  }
}

export function createProjectTaskRefreshQueue() {
  let refreshList = false
  const detailTaskIDs = new Set<string>()
  const deletedTaskIDs = new Set<string>()

  return {
    enqueue(event: Extract<ProjectTaskEventClassification, { relevant: true }>) {
      if (event.refreshList) refreshList = true
      if (event.deletedTaskID) {
        deletedTaskIDs.add(event.deletedTaskID)
        detailTaskIDs.delete(event.deletedTaskID)
      }
      for (const taskID of event.detailTaskIDs) {
        if (deletedTaskIDs.has(taskID)) continue
        detailTaskIDs.add(taskID)
      }
    },

    drain(selectedID: string) {
      const result = {
        refreshList,
        refreshSelectedDetail: Boolean(selectedID && detailTaskIDs.has(selectedID)),
      }
      refreshList = false
      detailTaskIDs.clear()
      deletedTaskIDs.clear()
      return result
    },

    clear() {
      refreshList = false
      detailTaskIDs.clear()
      deletedTaskIDs.clear()
    },
  }
}

export type ProjectTasksCacheIdentity = {
  domain: string
  serverKey: string
  url: string
  sdkVersion: number
  client: object
}

const clientIDs = new WeakMap<object, number>()
let nextClientID = 1

function clientIdentity(client: object): number {
  const existing = clientIDs.get(client)
  if (existing !== undefined) return existing
  const id = nextClientID++
  clientIDs.set(client, id)
  return id
}

export function buildProjectTasksCacheKey(identity: ProjectTasksCacheIdentity): string {
  return JSON.stringify([
    identity.domain,
    identity.serverKey,
    identity.url,
    identity.sdkVersion,
    clientIdentity(identity.client),
  ])
}

export function createProjectTasksCache(maxEntries = 16) {
  const entries = new Map<string, RecentProjectTask[]>()
  const issuedSeq = new Map<string, number>()

  function trim() {
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next().value
      if (oldest === undefined) break
      entries.delete(oldest)
      issuedSeq.delete(oldest)
    }
  }

  return {
    get(key: string): RecentProjectTask[] | undefined {
      const cached = entries.get(key)
      if (!cached) return undefined
      entries.delete(key)
      entries.set(key, cached)
      return cached.slice()
    },

    beginRequest(key: string): number {
      const next = (issuedSeq.get(key) ?? 0) + 1
      issuedSeq.set(key, next)
      return next
    },

    commit(key: string, seq: number, tasks: readonly RecentProjectTask[]): boolean {
      if (issuedSeq.get(key) !== seq) return false
      if (entries.has(key)) entries.delete(key)
      entries.set(key, tasks.slice())
      trim()
      return true
    },

    invalidate(key: string) {
      issuedSeq.set(key, (issuedSeq.get(key) ?? 0) + 1)
      entries.delete(key)
    },

    clear() {
      entries.clear()
      issuedSeq.clear()
    },
  }
}

export const projectTasksCache = createProjectTasksCache()
