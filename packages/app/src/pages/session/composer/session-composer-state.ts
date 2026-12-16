import { createEffect, createMemo, on, onCleanup, onMount } from "solid-js"
import { createStore, produce } from "solid-js/store"
import type { PermissionRequest, QuestionRequest, Todo } from "@opencode-ai/sdk/v2"
import { useParams } from "@solidjs/router"
import { showToast } from "@opencode-ai/ui/toast"
import { useGlobalSync } from "@/context/global-sync"
import { useLanguage } from "@/context/language"
import { usePermission } from "@/context/permission"
import { useSDK } from "@/context/sdk"
import { useSync } from "@/context/sync"
import { composerDriver, composerEnabled, composerEvent } from "@/testing/session-composer"
import { sessionPermissionRequest, sessionQuestionRequest, sessionQuestionRequests } from "./session-request-tree"
import { working as sessionWorking } from "@opencode-ai/ui/session-activity"
import {
  questionRequestNotFound,
  questionSessionEnded,
} from "./session-question-dock-helpers"
import { todoState } from "./session-composer-state-helpers"
import { questionDrafts, questionKey } from "./session-question-draft"
import { useQuestionResponse } from "./session-question-response"
import { permissionPerf } from "@/utils/permission-perf"

export { todoState }

export function createSessionComposerState(options?: { closeMs?: number | (() => number) }) {
  const params = useParams()
  const sdk = useSDK()
  const sync = useSync()
  const globalSync = useGlobalSync()
  const language = useLanguage()
  const permission = usePermission()
  const questionResponse = useQuestionResponse()
  const responseKey = (request: Pick<QuestionRequest, "id" | "sessionID">) =>
    questionKey(questionResponse.backend(sdk.directory), sdk.directory, request)
  // Hide submissions locally without deleting authoritative requests: an HTTP failure
  // can restore the dock, but cannot resurrect a request already settled by SSE.
  const [responses, setResponses] = createStore<Record<string, Pick<QuestionRequest, "id" | "sessionID">>>({})

  const respondQuestion = (request: QuestionRequest) => {
    console.debug(
      `[question-response] begin id=${request.id} session=${request.sessionID} at=${performance.now().toFixed(1)}`,
    )
    setResponses(responseKey(request), { id: request.id, sessionID: request.sessionID })
  }

  const restoreQuestion = (request: QuestionRequest) => {
    console.debug(`[question-response] restore id=${request.id} session=${request.sessionID}`)
    const key = responseKey(request)
    setResponses(
      produce((draft) => {
        delete draft[key]
      }),
    )
  }

  createEffect(() => {
    for (const [key, request] of Object.entries(responses)) {
      const { id, sessionID } = request
      if (key === responseKey(request) && sync.data.question[sessionID]?.some((item) => item.id === id)) continue
      console.debug(`[question-response] settled id=${id} session=${sessionID}`)
      setResponses(
        produce((draft) => {
          delete draft[key]
        }),
      )
    }
  })

  const isSkippedQuestion = (request: QuestionRequest): boolean => {
    return questionSessionEnded(request, sync.data.message[request.sessionID] ?? [])
  }

  const questionRequest = createMemo((): QuestionRequest | undefined => {
    return sessionQuestionRequest(
      sync.data.session,
      sync.data.question,
      params.id,
      (request) => !responses[responseKey(request)] && !isSkippedQuestion(request),
    )
  })

  const skippedQuestionRequests = createMemo((): QuestionRequest[] => {
    return sessionQuestionRequests(sync.data.session, sync.data.question, params.id, isSkippedQuestion)
  })

  const clearSkippedQuestions = () => {
    const directory = sdk.directory
    const client = sdk.client
    for (const request of skippedQuestionRequests()) {
      const response = questionResponse.capture(directory, request)
      const { submission } = questionDrafts.open(response.key)
      if (!submission.acquire()) continue
      console.debug(`[composer] clear ended question id=${request.id} session=${request.sessionID}`)
      void client.question.reject({ requestID: request.id }).then(
        () => response.finish(),
        (err: unknown) => {
          if (questionRequestNotFound(err, request.id)) {
            response.finish(true)
            return
          }
          submission.release()
          console.warn(`[composer] failed to reject skipped question ${request.id}`, err)
          if (response.current() && sdk.directory === directory) {
            const description = err instanceof Error ? err.message : String(err)
            showToast({ title: language.t("common.requestFailed"), description })
          }
        },
      )
    }
  }

  const permissionRequest = createMemo((): PermissionRequest | undefined => {
    return sessionPermissionRequest(sync.data.session, sync.data.permission, params.id, (item) => {
      return !permission.autoResponds(item, sdk.directory)
    })
  })

  const blocked = createMemo(() => {
    const id = params.id
    if (!id) return false
    return !!permissionRequest() || !!questionRequest()
  })

  const [test, setTest] = createStore({
    on: false,
    live: undefined as boolean | undefined,
    todos: undefined as Todo[] | undefined,
  })

  const pull = () => {
    const id = params.id
    if (!id) {
      setTest({ on: false, live: undefined, todos: undefined })
      return
    }

    const next = composerDriver(id)
    if (!next) {
      setTest({ on: false, live: undefined, todos: undefined })
      return
    }

    setTest({
      on: true,
      live: next.live,
      todos: next.todos?.map((todo) => ({ ...todo })),
    })
  }

  onMount(() => {
    if (!composerEnabled()) return

    pull()
    createEffect(on(() => params.id, pull, { defer: true }))

    const onEvent = (event: Event) => {
      const detail = (event as CustomEvent<{ sessionID?: string }>).detail
      if (detail?.sessionID !== params.id) return
      pull()
    }

    window.addEventListener(composerEvent, onEvent)
    onCleanup(() => window.removeEventListener(composerEvent, onEvent))
  })

  const todos = createMemo((): Todo[] => {
    if (test.on && test.todos !== undefined) return test.todos
    const id = params.id
    if (!id) return []
    return globalSync.session.todo.get(sync.directory, id) ?? []
  })

  const done = createMemo(
    () => todos().length > 0 && todos().every((todo) => todo.status === "completed" || todo.status === "cancelled"),
  )

  const busy = createMemo(() => {
    const id = params.id
    return !!id && sessionWorking(sync.session.status.get(id), sync.data.message[id])
  })
  const live = createMemo(() => {
    if (test.on && test.live !== undefined) return test.live
    return busy() || blocked()
  })

  const [store, setStore] = createStore({
    dock: todos().length > 0 && live(),
    closing: false,
    opening: false,
  })

  const permissionResponding = createMemo(() => {
    const perm = permissionRequest()
    if (!perm) return false
    return permission.replyState(perm, sdk.directory) === "responding"
  })

  const decide = (response: "once" | "always" | "reject") => {
    const perm = permissionRequest()
    if (!perm) return
    if (permissionResponding()) return
    permissionPerf("decide-click", `request=${perm.id} response=${response}`)
    permission
      .respond({ sessionID: perm.sessionID, permissionID: perm.id, response, directory: sdk.directory })
      .then(() => {
        permissionPerf("http-settled", `request=${perm.id}`)
      })
      .catch((err: unknown) => {
        const description = err instanceof Error ? err.message : String(err)
        showToast({ title: language.t("common.requestFailed"), description })
      })
  }

  let timer: number | undefined
  let raf: number | undefined

  const closeMs = () => {
    const value = options?.closeMs
    if (typeof value === "function") return Math.max(0, value())
    if (typeof value === "number") return Math.max(0, value)
    return 400
  }

  const scheduleClose = () => {
    if (timer) window.clearTimeout(timer)
    timer = window.setTimeout(() => {
      setStore({ dock: false, closing: false })
      timer = undefined
    }, closeMs())
  }

  createEffect(
    on(
      () => [todos().length, done(), live()] as const,
      ([count, complete, active]) => {
        if (raf) cancelAnimationFrame(raf)
        raf = undefined

        const next = todoState({
          count,
          done: complete,
          live: active,
        })

        // hide: no todos, or all completed while idle — close dock UI only.
        // Keep the shared session todo cache intact so the float / project-task panel can
        // still show completed items (previously "clear" wiped the store).
        if (next === "hide") {
          if (timer) window.clearTimeout(timer)
          timer = undefined
          setStore({ dock: false, closing: false, opening: false })
          console.log(
            `[composer-todo] state=hide session=${params.id ?? "none"} count=${count} done=${complete} live=${active}`,
          )
          return
        }

        if (next === "open") {
          if (timer) window.clearTimeout(timer)
          timer = undefined
          const hidden = !store.dock || store.closing
          setStore({ dock: true, closing: false })
          if (hidden) {
            setStore("opening", true)
            raf = requestAnimationFrame(() => {
              setStore("opening", false)
              raf = undefined
            })
            return
          }
          setStore("opening", false)
          return
        }

        setStore({ dock: true, opening: false, closing: true })
        if (!timer) scheduleClose()
      },
    ),
  )

  onCleanup(() => {
    if (!timer) return
    window.clearTimeout(timer)
  })

  onCleanup(() => {
    if (!raf) return
    cancelAnimationFrame(raf)
  })

  return {
    busy,
    blocked,
    questionRequest,
    respondQuestion,
    restoreQuestion,
    skippedQuestionRequests,
    clearSkippedQuestions,
    permissionRequest,
    permissionResponding,
    permissionFailed: () => {
      const request = permissionRequest()
      return !!request && permission.replyState(request, sdk.directory) === "auto-failed"
    },
    decide,
    todos,
    dock: () => store.dock,
    closing: () => store.closing,
    opening: () => store.opening,
  }
}

export type SessionComposerState = ReturnType<typeof createSessionComposerState>
