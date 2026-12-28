import { For, Show, createEffect, createMemo, onCleanup, onMount, type Component } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { useMutation } from "@tanstack/solid-query"
import { Button } from "@opencode-ai/ui/button"
import { DockPrompt } from "@opencode-ai/ui/dock-prompt"
import { Icon } from "@opencode-ai/ui/icon"
import { IconButton } from "@opencode-ai/ui/icon-button"
import { showToast } from "@opencode-ai/ui/toast"
import { Tooltip } from "@opencode-ai/ui/tooltip"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import type { QuestionAnswer, QuestionRequest } from "@opencode-ai/sdk/v2"
import { useLanguage } from "@/context/language"
import { useSDK } from "@/context/sdk"
import { useSync } from "@/context/sync"
import { usePlatform } from "@/context/platform"
import { ACCEPTED_IMAGE_TYPES } from "@/constants/file-picker"
import { PromptImageAttachments } from "@/components/prompt-input/image-attachments"
import { PromptImagePreview } from "@/components/prompt-input/image-preview"
import { uuid } from "@/utils/uuid"
import {
  questionAnswered,
  questionAttachments,
  questionReply,
  questionRequestNotFound,
  questionSecondsRemaining,
  questionSubmitKey,
  type QuestionImage as Image,
} from "./session-question-dock-helpers"
import { captureQuestionFlipSource } from "./session-question-flip"
import { clearQuestionHandoff, rememberQuestionHandoff } from "./session-question-handoff"
import { questionDrafts } from "./session-question-draft"
import { useQuestionResponse } from "./session-question-response"

function textPart(part: QuestionAnswer[number]): part is string {
  return typeof part === "string"
}

export const SessionQuestionDock: Component<{
  request: QuestionRequest
  collapsed?: boolean
  onCollapsedChange?: (collapsed: boolean) => void
  docked?: boolean
  onSubmit: () => void
  onSubmitFailed?: () => void
}> = (props) => {
  const sdk = useSDK()
  const sync = useSync()
  const language = useLanguage()
  const dialog = useDialog()
  const platform = usePlatform()
  const directory = sdk.directory
  const client = sdk.client
  const { id: requestID, sessionID } = props.request
  const response = useQuestionResponse().capture(directory, props.request)
  const current = () => response.current() && sdk.directory === directory
  const { draft: cached, submission, save } = questionDrafts.open(response.key)

  const questions = createMemo(() => props.request.questions)
  const total = createMemo(() => questions().length)

  const [store, setStore] = createStore({
    tab: cached?.tab ?? 0,
    answers: cached?.answers ?? ([] as QuestionAnswer[]),
    custom: cached?.custom ?? ([] as string[]),
    customOn: cached?.customOn ?? ([] as boolean[]),
    images: cached?.images ?? ([] as Image[][]),
    editing: cached?.editing ?? false,
    sending: false,
    copiedOption: "",
    focusedOption: -1, // -1 means no option focused, 0-n for options, options.length for custom
    remaining: questionSecondsRemaining(props.request.expiresAt, Date.now(), props.request.timeoutPause),
    countdownPaused: false,
  })

  let root: HTMLDivElement | undefined
  let replied = false
  let max = ""
  const countdownLabel = () =>
    language.t(props.request.fixedDeadline ? "session.question.fixedTimeout" : "session.question.timeout", {
      seconds: store.remaining ?? 0,
    })
  let copiedTimer: ReturnType<typeof setTimeout> | undefined
  let submittedAt = 0

  const question = createMemo(() => questions()[store.tab])
  const options = createMemo(() => question()?.options ?? [])
  const input = createMemo(() => store.custom[store.tab] ?? "")
  const images = createMemo(() => store.images[store.tab] ?? [])
  const attachments = createMemo(() => questionAttachments(images()))
  const on = createMemo(() => store.customOn[store.tab] === true)
  const multi = createMemo(() => question()?.multiple === true)

  const summary = createMemo(() => {
    const n = Math.min(store.tab + 1, total())
    return language.t("session.question.progress", { current: n, total: total() })
  })

  const last = createMemo(() => store.tab >= total() - 1)

  createEffect(() => {
    const lastTab = Math.max(0, total() - 1)
    setStore("tab", (tab) => Math.min(tab, lastTab))
  })

  createEffect(() => {
    const expiresAt = props.request.expiresAt
    const pause = props.request.timeoutPause
    if (expiresAt === undefined) {
      setStore({ remaining: undefined, countdownPaused: false })
      return
    }
    const requestID = props.request.id
    console.debug(`[question-dock] countdown start id=${requestID} expiresAt=${expiresAt}`)
    let expired = false
    const update = () => {
      const paused = !!pause && pause.until > Date.now()
      const remaining = questionSecondsRemaining(expiresAt, Date.now(), pause)
      setStore("countdownPaused", paused)
      setStore("remaining", remaining)
      if (remaining !== 0 || expired) return
      expired = true
      console.debug(`[question-dock] countdown reached deadline id=${requestID}; awaiting backend settlement`)
    }
    update()
    const timer = setInterval(update, 250)
    const visible = () => {
      if (!document.hidden) update()
    }
    document.addEventListener("visibilitychange", visible)
    onCleanup(() => {
      clearInterval(timer)
      document.removeEventListener("visibilitychange", visible)
      console.debug(`[question-dock] countdown stopped id=${requestID}`)
    })
  })

  const customUpdate = (value: string, selected: boolean = on()) => {
    const prev = input().trim()
    const next = value.trim()

    setStore("custom", store.tab, value)
    if (!selected) return

    if (multi()) {
      setStore("answers", store.tab, (current = []) => {
        const removed = prev
          ? current.filter((item: QuestionAnswer[number]) => !textPart(item) || item.trim() !== prev)
          : current
        if (!next) return removed
        if (removed.some((item: QuestionAnswer[number]) => textPart(item) && item.trim() === next)) return removed
        return [...removed, next]
      })
      return
    }

    setStore("answers", store.tab, next ? [next] : [])
  }

  const measure = () => {
    if (!root) return

    const dock = root.closest('[data-component="session-prompt-dock"]')
    if (!(dock instanceof HTMLElement)) return

    const panel = dock.closest('[data-slot="session-main-panel"]')
    const top = panel instanceof HTMLElement ? panel.getBoundingClientRect().top : 0
    if (!top) {
      if (!max) return
      max = ""
      root.style.removeProperty("--question-prompt-max-height")
      return
    }

    const dockBottom = dock.getBoundingClientRect().bottom
    const below = Math.max(0, dockBottom - root.getBoundingClientRect().bottom)
    const gap = 8
    const next = `${Math.max(240, Math.floor(dockBottom - top - gap - below))}px`
    if (next === max) return
    max = next
    root.style.setProperty("--question-prompt-max-height", next)
  }

  onMount(() => {
    let hovered = root?.matches(":hover") ?? false
    let focused = false
    let stopped = false
    let updates = Promise.resolve()
    const updateFocus = (paused: boolean, reason: string) => {
      console.debug(`[question-dock] countdown focus id=${props.request.id} paused=${paused} reason=${reason}`)
      updates = updates.then(async () => {
        if (paused && stopped) return
        try {
          const result = await client.question.focus({ requestID, focused: paused })
          console.debug(`[question-dock] countdown focus acknowledged id=${props.request.id} paused=${paused}`)
          const next = result.data
          if (stopped || replied || !current() || next?.id !== requestID || next.sessionID !== sessionID) return
          const requests = sync.data.question[sessionID]
          if (!requests?.some((q) => q.id === requestID)) return
          sync.set(
            "question",
            sessionID,
            reconcile(requests.map((q) =>
              q.id === requestID ? { ...q, expiresAt: next.expiresAt, timeoutPause: next.timeoutPause } : q,
            )),
          )
        } catch (error) {
          console.debug(`[question-dock] countdown focus failed id=${props.request.id} error=${String(error)}`)
        }
      })
    }
    const checkFocus = () => {
      if (stopped) return
      const next =
        props.request.expiresAt !== undefined &&
        !props.request.fixedDeadline &&
        !document.hidden &&
        document.hasFocus() &&
        (props.collapsed
          ? hovered
          : hovered || !!root?.contains(document.activeElement) || store.focusedOption >= 0)
      if (next === focused) return
      focused = next
      console.debug(
        `[question-dock] countdown interaction id=${props.request.id} focused=${next} hovered=${hovered} window=${document.hasFocus()} hidden=${document.hidden} target=${document.activeElement?.getAttribute("data-slot") ?? document.activeElement?.tagName ?? "none"}`,
      )
      updateFocus(next, "interaction")
    }
    const enter = () => {
      hovered = true
      checkFocus()
    }
    const leave = () => {
      hovered = false
      checkFocus()
    }
    const focus = () => queueMicrotask(checkFocus)
    const focusOut = () =>
      queueMicrotask(() => {
        if (stopped) return
        if (!root?.contains(document.activeElement)) setStore("focusedOption", -1)
        checkFocus()
      })
    root?.addEventListener("pointerenter", enter)
    root?.addEventListener("pointerleave", leave)
    document.addEventListener("focusin", focus)
    document.addEventListener("focusout", focusOut)
    window.addEventListener("focus", focus)
    window.addEventListener("blur", focus)
    document.addEventListener("visibilitychange", focus)
    const heartbeat = setInterval(() => {
      checkFocus()
      if (focused) updateFocus(true, "heartbeat")
    }, 5000)
    checkFocus()

    let raf: number | undefined
    const update = () => {
      if (raf !== undefined) cancelAnimationFrame(raf)
      raf = requestAnimationFrame(() => {
        raf = undefined
        measure()
      })
    }

    update()
    window.addEventListener("resize", update)

    const dock = root?.closest('[data-component="session-prompt-dock"]')
    const panel = dock instanceof HTMLElement ? dock.closest('[data-slot="session-main-panel"]') : undefined
    const observer = new ResizeObserver(update)
    if (dock instanceof HTMLElement) observer.observe(dock)
    if (panel instanceof HTMLElement) observer.observe(panel)

    // Keyboard navigation
    const handleKeyDown = (e: KeyboardEvent) => {
      if (props.collapsed || store.sending || e.defaultPrevented) return
      if (
        e.target instanceof Element &&
        e.target.closest(
          'input, textarea, select, [contenteditable="true"], [role="dialog"], [role="menu"], [role="listbox"]',
        )
      )
        return

      if (questionSubmitKey(e, platform.os)) {
        e.preventDefault()
        e.stopPropagation()
        console.debug(
          `[question-dock] shortcut handled id=${props.request.id} session=${props.request.sessionID} os=${platform.os ?? "unknown"} target=dock`,
        )
        next("command-enter")
        return
      }

      // Arrow key navigation
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault()
        const totalOptions = options().length + 1 // +1 for custom option

        setStore("focusedOption", (current) => {
          const next =
            e.key === "ArrowDown"
              ? (current + 1) % totalOptions
              : current === -1
                ? totalOptions - 1
                : (current - 1 + totalOptions) % totalOptions
          console.debug(`[question-dock] keyboard focus id=${props.request.id} option=${next}`)
          queueMicrotask(checkFocus)
          return next
        })
        return
      }

      // Enter key to select focused option
      if (e.key === "Enter" && store.focusedOption !== -1) {
        e.preventDefault()
        selectOption(store.focusedOption)
        return
      }
    }

    const handlePointerDown = (event: PointerEvent) => {
      console.debug(`[question-dock] keyboard focus cleared id=${props.request.id} reason=pointer`)
      setStore("focusedOption", -1)
      if (
        event.target instanceof Element &&
        root?.contains(event.target) &&
        !event.target.closest("button, input, textarea, select, a, [contenteditable]")
      ) {
        root.focus({ preventScroll: true })
      }
      queueMicrotask(checkFocus)
    }

    // Capture before embedded terminals/editors can consume the shortcut.
    window.addEventListener("keydown", handleKeyDown, { capture: true })
    window.addEventListener("pointerdown", handlePointerDown, true)

    onCleanup(() => {
      stopped = true
      clearInterval(heartbeat)
      root?.removeEventListener("pointerenter", enter)
      root?.removeEventListener("pointerleave", leave)
      document.removeEventListener("focusin", focus)
      document.removeEventListener("focusout", focusOut)
      window.removeEventListener("focus", focus)
      window.removeEventListener("blur", focus)
      document.removeEventListener("visibilitychange", focus)
      if (focused && !replied) updateFocus(false, "unmount")
      window.removeEventListener("resize", update)
      window.removeEventListener("keydown", handleKeyDown, { capture: true })
      window.removeEventListener("pointerdown", handlePointerDown, true)
      observer.disconnect()
      if (raf !== undefined) cancelAnimationFrame(raf)
    })
  })

  onCleanup(() => {
    if (copiedTimer) clearTimeout(copiedTimer)
    save(store)
  })

  const finish = (missing = false) => {
    replied = true
    response.finish(missing)
  }

  const fail = (err: unknown, handoff?: ReturnType<typeof rememberQuestionHandoff>) => {
    const message = err instanceof Error ? err.message : String(err)
    console.warn(
      `[question-dock] response failed id=${requestID} elapsed=${(performance.now() - submittedAt).toFixed(1)}ms error=${message}`,
    )
    if (handoff) clearQuestionHandoff(handoff)
    if (questionRequestNotFound(err, requestID)) {
      finish(true)
      return
    }

    submission.release()
    if (!current()) return
    props.onSubmitFailed?.()
    showToast({ title: language.t("common.requestFailed"), description: message })
  }

  const replyMutation = useMutation(() => ({
    mutationFn: async (answers: QuestionAnswer[]) => {
      console.debug(`[question-dock] reply dispatch id=${requestID} session=${sessionID}`)
      return client.question.reply({ requestID, answers })
    },
    onMutate: (answers: QuestionAnswer[]) => {
      submittedAt = performance.now()
      save(store)
      if (!current()) return
      const request = props.request
      props.onSubmit()
      return rememberQuestionHandoff({ request, answers })
    },
    onSuccess: () => {
      console.debug(
        `[question-dock] reply success id=${requestID} session=${sessionID} elapsed=${(performance.now() - submittedAt).toFixed(1)}ms`,
      )
      finish()
    },
    onError: (err, _answers, handoff) => fail(err, handoff),
  }))

  const rejectMutation = useMutation(() => ({
    mutationFn: async () => {
      console.debug(`[question-dock] reject dispatch id=${requestID} session=${sessionID}`)
      return client.question.reject({ requestID })
    },
    onMutate: () => {
      submittedAt = performance.now()
      save(store)
      if (current()) props.onSubmit()
    },
    onSuccess: () => {
      console.debug(
        `[question-dock] reject success id=${requestID} session=${sessionID} elapsed=${(performance.now() - submittedAt).toFixed(1)}ms`,
      )
      finish()
    },
    onError: (err) => fail(err),
  }))

  const sending = createMemo(() => replyMutation.isPending || rejectMutation.isPending)

  createEffect(() => setStore("sending", sending()))

  const reply = (answers: QuestionAnswer[], source: "command-enter" | "submit-button") => {
    if (!current() || sending() || !submission.acquire()) {
      console.debug(
        `[question-dock] reply blocked id=${props.request.id} session=${props.request.sessionID} source=${source}`,
      )
      return
    }
    console.debug(
      `[question-dock] reply acquired id=${props.request.id} session=${props.request.sessionID} source=${source}`,
    )
    replyMutation.mutate(answers)
  }

  const reject = (source: "dismiss-button" = "dismiss-button") => {
    if (!current() || sending() || !submission.acquire()) {
      console.debug(
        `[question-dock] reject blocked id=${props.request.id} session=${props.request.sessionID} source=${source}`,
      )
      return
    }
    console.debug(
      `[question-dock] reject acquired id=${props.request.id} session=${props.request.sessionID} source=${source}`,
    )
    rejectMutation.mutate()
  }

  const submit = (source: "command-enter" | "submit-button") => {
    const answers = questionReply(questions(), store.answers, store.images)
    captureQuestionFlipSource({
      requestID: props.request.id,
      sessionID: props.request.sessionID,
      source: root,
    })
    reply(answers, source)
  }

  const pick = (answer: string, custom: boolean = false) => {
    setStore("answers", store.tab, [answer])
    if (custom) setStore("custom", store.tab, answer)
    if (!custom) setStore("customOn", store.tab, false)
    setStore("editing", false)
  }

  const toggle = (answer: string) => {
    setStore("answers", store.tab, (current = []) => {
      if (current.includes(answer)) return current.filter((item) => item !== answer)
      return [...current, answer]
    })
  }

  const customToggle = () => {
    if (sending()) return

    if (!multi()) {
      setStore("customOn", store.tab, true)
      setStore("editing", true)
      customUpdate(input(), true)
      return
    }

    const next = !on()
    setStore("customOn", store.tab, next)
    if (next) {
      setStore("editing", true)
      customUpdate(input(), true)
      return
    }

    const value = input().trim()
    if (value)
      setStore("answers", store.tab, (current = []) =>
        current.filter((item: QuestionAnswer[number]) => !textPart(item) || item.trim() !== value),
      )
    setStore("editing", false)
  }

  const customOpen = () => {
    if (sending()) return
    if (!on()) setStore("customOn", store.tab, true)
    setStore("editing", true)
    customUpdate(input(), true)
  }

  const selectOption = (optIndex: number) => {
    if (sending()) return

    if (optIndex === options().length) {
      customOpen()
      return
    }

    const opt = options()[optIndex]
    if (!opt) return
    if (multi()) {
      toggle(opt.label)
      return
    }
    pick(opt.label)
  }

  const copyOption = async (optIndex: number, event: MouseEvent) => {
    event.preventDefault()
    event.stopPropagation()

    const opt = options()[optIndex]
    if (!opt) return

    const key = `${store.tab}:${optIndex}`
    const value = opt.description ? `${opt.label}\n${opt.description}` : opt.label
    console.debug(
      `[question-dock] option copy dispatch id=${props.request.id} session=${props.request.sessionID} question=${store.tab} option=${optIndex}`,
    )
    try {
      await navigator.clipboard.writeText(value)
      console.debug(
        `[question-dock] option copy success id=${props.request.id} session=${props.request.sessionID} question=${store.tab} option=${optIndex}`,
      )
      setStore("copiedOption", key)
      if (copiedTimer) clearTimeout(copiedTimer)
      copiedTimer = setTimeout(() => setStore("copiedOption", ""), 2000)
    } catch (err) {
      console.error(
        `[question-dock] option copy failed id=${props.request.id} session=${props.request.sessionID} question=${store.tab} option=${optIndex}`,
        err,
      )
      showToast({
        title: language.t("common.requestFailed"),
        description: err instanceof Error ? err.message : String(err),
      })
    }
  }

  const commitCustom = () => {
    setStore("editing", false)
    customUpdate(input())
  }

  const addImage = async (file: File) => {
    if (!ACCEPTED_IMAGE_TYPES.includes(file.type)) return
    const tab = store.tab

    const url = await new Promise<string | null>((resolve) => {
      const reader = new FileReader()
      reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : null)
      reader.onerror = () => resolve(null)
      reader.readAsDataURL(file)
    })
    if (!url) return

    setStore("images", tab, (list = []) => [
      ...list,
      {
        type: "image" as const,
        id: uuid(),
        mime: file.type,
        dataUrl: url,
        filename: file.name || "image",
      },
    ])
  }

  const removeImage = (id: string) => {
    setStore("images", store.tab, (list = []) => list.filter((item: Image) => item.id !== id))
  }

  const pasteImage = async (event: ClipboardEvent) => {
    if (store.sending) return

    const data = event.clipboardData
    if (!data) return
    const files = Array.from(data.items)
      .filter((item: DataTransferItem) => item.kind === "file" && ACCEPTED_IMAGE_TYPES.includes(item.type))
      .map((item) => item.getAsFile())
      .filter((item): item is File => !!item)

    if (files.length > 0) {
      event.preventDefault()
      event.stopPropagation()
      await Promise.all(files.map(addImage))
      return
    }

    const text = data.getData("text/plain") ?? ""
    if (!text && platform.readClipboardImage) {
      const file = await platform.readClipboardImage()
      if (!file) return
      event.preventDefault()
      event.stopPropagation()
      await addImage(file)
    }
  }

  const next = (source: "command-enter" | "submit-button") => {
    if (sending()) return
    if (store.editing) commitCustom()

    if (store.tab >= total() - 1) {
      submit(source)
      return
    }

    setStore("tab", store.tab + 1)
    setStore("editing", false)
    setStore("focusedOption", -1)
  }

  const back = () => {
    if (sending()) return
    if (store.tab <= 0) return
    setStore("tab", store.tab - 1)
    setStore("editing", false)
    setStore("focusedOption", -1)
  }

  const jump = (tab: number) => {
    if (sending()) return
    setStore("tab", tab)
    setStore("editing", false)
    setStore("focusedOption", -1)
  }

  createEffect(() => {
    if (!props.collapsed) return
    if (store.focusedOption !== -1) setStore("focusedOption", -1)
  })

  return (
    <DockPrompt
      kind="question"
      collapsed={props.collapsed}
      onCollapsedChange={(next) => {
        console.debug(
          `[question-dock] collapsed=${next} id=${props.request.id} session=${props.request.sessionID}`,
        )
        props.onCollapsedChange?.(next)
      }}
      docked={props.docked}
      ref={(el) => {
        root = el
        el.tabIndex = -1
      }}
      expandLabel={language.t("session.question.expand")}
      collapseLabel={language.t("session.question.collapse")}
      header={
        <>
          <div data-slot="question-header-meta">
            <div data-slot="question-header-title">{summary()}</div>
            <Show when={store.remaining !== undefined}>
              <span
                data-slot="question-countdown"
                data-paused={store.countdownPaused}
                data-urgent={(store.remaining ?? 0) <= 30}
                role="timer"
                aria-label={countdownLabel()}
                title={language.t("session.question.timeoutHint")}
              >
                <Icon name="clock" size="small" />
                {countdownLabel()}
              </span>
            </Show>
          </div>
          <Show when={total() > 1}>
            <div data-slot="question-progress">
              <For each={questions()}>
                {(_, i) => (
                  <button
                    type="button"
                    data-slot="question-progress-segment"
                    data-active={i() === store.tab}
                    data-answered={questionAnswered(
                      store.answers[i()],
                      store.custom[i()],
                      store.customOn[i()],
                      store.images[i()],
                    )}
                    disabled={store.sending}
                    onClick={() => jump(i())}
                    aria-label={`${language.t("ui.tool.questions")} ${i() + 1}`}
                    aria-current={i() === store.tab ? "step" : undefined}
                  >
                    {i() + 1}
                  </button>
                )}
              </For>
            </div>
          </Show>
        </>
      }
      footer={
        <div data-slot="question-footer-actions">
          <Button variant="ghost" size="large" disabled={sending()} onClick={() => reject()}>
            {language.t("ui.common.dismiss")}
          </Button>
          <Show when={store.tab > 0}>
            <Button variant="secondary" size="large" disabled={sending()} onClick={back}>
              {language.t("ui.common.back")}
            </Button>
          </Show>
          <Button
            variant={last() ? "primary" : "secondary"}
            size="large"
            disabled={sending()}
            onClick={() => next("submit-button")}
          >
            {last() ? language.t("ui.common.submit") : language.t("ui.common.next")}
          </Button>
        </div>
      }
    >
      <div data-slot="question-text">{question()?.question}</div>
      <Show when={multi()} fallback={<div data-slot="question-hint">{language.t("ui.question.singleHint")}</div>}>
        <div data-slot="question-hint">{language.t("ui.question.multiHint")}</div>
      </Show>
      <div data-slot="question-options">
        <For each={options()}>
          {(opt, i) => {
            const picked = () => store.answers[store.tab]?.includes(opt.label) ?? false
            const focused = () => store.focusedOption === i()
            const copied = () => store.copiedOption === `${store.tab}:${i()}`
            return (
              <div data-slot="question-option-wrap" data-picked={picked()}>
                <button
                  data-slot="question-option"
                  data-picked={picked()}
                  data-focused={focused()}
                  role={multi() ? "checkbox" : "radio"}
                  aria-checked={picked()}
                  disabled={sending()}
                  onClick={() => selectOption(i())}
                >
                  <span data-slot="question-option-check" aria-hidden="true">
                    <span
                      data-slot="question-option-box"
                      data-type={multi() ? "checkbox" : "radio"}
                      data-picked={picked()}
                    >
                      <Show when={multi()} fallback={<span data-slot="question-option-radio-dot" />}>
                        <Icon name="check-small" size="small" />
                      </Show>
                    </span>
                  </span>
                  <span data-slot="question-option-main">
                    <span data-slot="option-label">{opt.label}</span>
                    <Show when={opt.description}>
                      <span data-slot="option-description">{opt.description}</span>
                    </Show>
                  </span>
                </button>
                <span data-slot="question-option-actions">
                  <Tooltip
                    value={copied() ? language.t("ui.message.copied") : language.t("ui.message.copy")}
                    placement="top"
                    gutter={4}
                    lazyMount
                  >
                    <IconButton
                      icon={copied() ? "check" : "copy"}
                      size="small"
                      variant="ghost"
                      disabled={sending()}
                      onMouseDown={(event) => {
                        event.preventDefault()
                        event.stopPropagation()
                      }}
                      onClick={(event) => void copyOption(i(), event)}
                      aria-label={copied() ? language.t("ui.message.copied") : language.t("ui.message.copy")}
                    />
                  </Tooltip>
                </span>
              </div>
            )
          }}
        </For>

        <Show
          when={store.editing}
          fallback={
            <div
              data-slot="question-option"
              data-custom="true"
              data-picked={on()}
              data-focused={store.focusedOption === options().length}
              role={multi() ? "checkbox" : "radio"}
              aria-checked={on()}
              aria-disabled={store.sending}
              tabIndex={store.sending ? -1 : 0}
              onClick={customOpen}
              onKeyDown={(e) => {
                if (store.sending) return
                if (e.key !== "Enter" && e.key !== " ") return
                e.preventDefault()
                customOpen()
              }}
            >
              <span
                data-slot="question-option-check"
                aria-hidden="true"
                onClick={(e) => {
                  e.preventDefault()
                  e.stopPropagation()
                  customToggle()
                }}
              >
                <span data-slot="question-option-box" data-type={multi() ? "checkbox" : "radio"} data-picked={on()}>
                  <Show when={multi()} fallback={<span data-slot="question-option-radio-dot" />}>
                    <Icon name="check-small" size="small" />
                  </Show>
                </span>
              </span>
              <span data-slot="question-option-main">
                <span data-slot="option-label">{language.t("ui.messagePart.option.typeOwnAnswer")}</span>
                <span data-slot="option-description">{input() || language.t("ui.question.custom.placeholder")}</span>
                <div
                  onClick={(e) => e.stopPropagation()}
                  onMouseDown={(e) => e.stopPropagation()}
                  onKeyDown={(e) => e.stopPropagation()}
                >
                  <PromptImageAttachments
                    attachments={attachments()}
                    onOpen={(file) =>
                      dialog.showForOwner(() => <PromptImagePreview attachment={file} attachments={attachments()} />)
                    }
                    onRemove={removeImage}
                    removeLabel={language.t("prompt.attachment.remove")}
                    class="px-0 pt-2"
                  />
                </div>
              </span>
            </div>
          }
        >
          <form
            data-slot="question-option"
            data-custom="true"
            data-picked={on()}
            data-focused={store.focusedOption === options().length}
            role={multi() ? "checkbox" : "radio"}
            aria-checked={on()}
            onMouseDown={(e) => {
              if (sending()) {
                e.preventDefault()
                return
              }
              if (e.target instanceof HTMLTextAreaElement) return
              const input = e.currentTarget.querySelector('[data-slot="question-custom-input"]')
              if (input instanceof HTMLTextAreaElement) input.focus()
            }}
            onSubmit={(e) => {
              e.preventDefault()
              commitCustom()
            }}
          >
            <span
              data-slot="question-option-check"
              aria-hidden="true"
              onClick={(e) => {
                e.preventDefault()
                e.stopPropagation()
                customToggle()
              }}
            >
              <span data-slot="question-option-box" data-type={multi() ? "checkbox" : "radio"} data-picked={on()}>
                <Show when={multi()} fallback={<span data-slot="question-option-radio-dot" />}>
                  <Icon name="check-small" size="small" />
                </Show>
              </span>
            </span>
            <span data-slot="question-option-main">
              <span data-slot="option-label">{language.t("ui.messagePart.option.typeOwnAnswer")}</span>
              <textarea
                ref={(el) =>
                  setTimeout(() => {
                    el.focus()
                    el.style.height = "auto"
                    el.style.height = `${el.scrollHeight}px`
                  }, 0)
                }
                data-slot="question-custom-input"
                placeholder={language.t("ui.question.custom.placeholder")}
                value={input()}
                rows={2}
                disabled={store.sending}
                onPaste={(e) => void pasteImage(e)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.preventDefault()
                    setStore("editing", false)
                    return
                  }
                  if (!questionSubmitKey(e, platform.os)) return
                  e.preventDefault()
                  console.debug(
                    `[question-dock] shortcut handled id=${props.request.id} session=${props.request.sessionID} os=${platform.os ?? "unknown"} target=custom-input`,
                  )
                  next("command-enter")
                }}
                onInput={(e) => {
                  customUpdate(e.currentTarget.value)
                  e.currentTarget.style.height = "auto"
                  e.currentTarget.style.height = `${e.currentTarget.scrollHeight}px`
                }}
              />
              <PromptImageAttachments
                attachments={attachments()}
                onOpen={(file) =>
                  dialog.showForOwner(() => <PromptImagePreview attachment={file} attachments={attachments()} />)
                }
                onRemove={removeImage}
                removeLabel={language.t("prompt.attachment.remove")}
                class="px-0 pt-2"
              />
            </span>
          </form>
        </Show>
      </div>
    </DockPrompt>
  )
}
