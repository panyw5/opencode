import type {
  Message,
  Session,
  Part,
  SnapshotFileDiff,
  SessionStatus,
  Provider,
  PermissionRequest,
} from "@opencode-ai/sdk/v2"
import { createMemo } from "solid-js"
import { createSimpleContext } from "./helper"
import { buildTaskSessionLookup, type TaskSessionLookup } from "../components/message-task-session"
import { PreloadMultiFileDiffResult } from "@pierre/diffs/ssr"

export type NormalizedProviderListResponse = {
  all: Map<string, Provider> | Provider[]
  default: {
    [key: string]: string
  }
  connected: Array<string>
}

type Data = {
  agent?: {
    name: string
    color?: string
  }[]
  provider?: NormalizedProviderListResponse
  session: Session[]
  session_status: {
    [sessionID: string]: SessionStatus
  }
  session_diff: {
    [sessionID: string]: SnapshotFileDiff[]
  }
  session_diff_preload?: {
    [sessionID: string]: PreloadMultiFileDiffResult<any>[]
  }
  message: {
    [sessionID: string]: Message[]
  }
  part: {
    [messageID: string]: Part[]
  }
  part_text_accum_delta?: {
    [partID: string]: string
  }
}

export type NavigateToSessionFn = (sessionID: string) => void

export type SessionHrefFn = (sessionID: string) => string

export type AbortSessionFn = (sessionID: string) => void | Promise<void>

export type AdvisorInterventionFn = (input: {
  sessionID: string
  callID: string
  action: "start" | "message" | "finish"
  message?: string
}) => void | Promise<void>

export type PresentationVariant = "thumbnail" | "original"

export type LoadPresentationFn = (input: {
  sessionID: string
  artifactID: string
  variant: PresentationVariant
  signal?: AbortSignal
}) => Promise<Blob>

export type OpenPresentationSourceFn = (input: { sessionID: string; path: string }) => void

export type OpenTaskFn = (input: { sessionID: string; kind: "project_task" | "scheduled_task"; taskID: string }) => void

export const { use: useData, provider: DataProvider } = createSimpleContext({
  name: "Data",
  init: (props: {
    data: Data
    directory: string
    onNavigateToSession?: NavigateToSessionFn
    onSessionHref?: SessionHrefFn
    onAbortSession?: AbortSessionFn
    onAdvisorIntervention?: AdvisorInterventionFn
    onOpenExternalSession?: (part: { sessionID: string; messageID: string; id: string }) => Promise<void>
    getPermissionRequests?: (sessionID: string) => readonly PermissionRequest[] | undefined
    onFocusPermissionRequest?: (requestID: string) => boolean
    loadPresentation?: LoadPresentationFn
    openPresentationSource?: OpenPresentationSourceFn
    loadOlderImageMessages?: (
      sessionID: string,
      signal: AbortSignal,
      receive: (items: { info: Message; parts: Part[] }[]) => void,
    ) => Promise<void>
    onOpenTask?: OpenTaskFn
  }) => {
    // One shared lookup per sessions snapshot: task tool cards resolve their
    // child session through it instead of scanning the full session list.
    const taskLookup = createMemo(() => buildTaskSessionLookup(props.data.session))
    return {
      get store() {
        return props.data
      },
      get directory() {
        return props.directory
      },
      get taskLookup(): TaskSessionLookup {
        return taskLookup()
      },
      navigateToSession: props.onNavigateToSession,
      sessionHref: props.onSessionHref,
      abortSession: props.onAbortSession,
      advisorIntervention: props.onAdvisorIntervention,
      openExternalSession: props.onOpenExternalSession,
      getPermissionRequests: props.getPermissionRequests,
      focusPermissionRequest: props.onFocusPermissionRequest,
      loadPresentation: props.loadPresentation,
      openPresentationSource: props.openPresentationSource,
      loadOlderImageMessages: props.loadOlderImageMessages,
      openTask: props.onOpenTask,
    }
  },
})
