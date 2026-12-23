import { Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { DockTray } from "@opencode-ai/ui/dock-surface"
import { Spinner } from "@opencode-ai/ui/spinner"
import { useLanguage } from "@/context/language"
import type { SessionHistoryOperation } from "@/context/global-sync/session-history-service"

export function SessionRevertProgress(props: { operation: SessionHistoryOperation }) {
  const language = useLanguage()
  const [elapsed, setElapsed] = createSignal(0)

  createEffect(() => {
    const startedAt = props.operation.startedAt
    const update = () => setElapsed(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)))
    update()
    const timer = window.setInterval(update, 500)
    onCleanup(() => window.clearInterval(timer))
  })

  const stageKey = createMemo(() => {
    const op = props.operation
    if (op.phase === "stopping") return "stopping"
    if (op.phase === "reconciling") return "reconciling"
    if (op.stage && op.stage !== "completed" && op.stage !== "failed") return op.stage
    return op.action === "unrevert" ? "unreverting" : "reverting"
  })

  const label = createMemo(() => {
    const op = props.operation
    switch (stageKey()) {
      case "stopping":
        return language.t("session.revertProgress.stopping")
      case "preparing":
        return language.t("session.revertProgress.preparing")
      case "checkpoint":
        return language.t("session.revertProgress.checkpoint")
      case "restoring":
        return language.t("session.revertProgress.restoring")
      case "reverting_files":
        if (op.filesTotal && op.filesTotal > 0) {
          return language.t("session.revertProgress.revertingFilesCount", {
            completed: op.filesCompleted ?? 0,
            total: op.filesTotal,
          })
        }
        return language.t("session.revertProgress.revertingFiles")
      case "computing_diff":
        return language.t("session.revertProgress.computingDiff")
      case "committing":
        return language.t("session.revertProgress.committing")
      case "reconciling":
        return language.t("session.revertProgress.reconciling")
      case "unreverting":
        return language.t("session.revertProgress.unreverting")
      default:
        return language.t("session.revertProgress.reverting")
    }
  })

  const percent = createMemo(() => {
    const total = props.operation.filesTotal
    if (!total || total <= 0) return undefined
    const completed = props.operation.filesCompleted ?? 0
    return Math.max(0, Math.min(100, Math.round((completed / total) * 100)))
  })

  return (
    <DockTray data-component="session-revert-progress" data-stage={stageKey()} role="status" aria-live="polite">
      <div class="px-3 py-2 flex flex-col gap-1.5">
        <div class="flex items-center gap-2 min-w-0">
          <Spinner class="size-3.5 shrink-0 text-text-interactive-base" />
          <span class="min-w-0 flex-1 truncate text-13-medium text-text-strong">{label()}</span>
          <Show when={elapsed() >= 2}>
            <span class="shrink-0 text-12-regular tabular-nums text-text-weak">{elapsed()}s</span>
          </Show>
        </div>
        <Show when={percent() !== undefined}>
          <div class="h-1 w-full overflow-hidden rounded-full bg-surface-base">
            <div
              class="h-full rounded-full bg-text-interactive-base transition-[width] duration-150"
              style={{ width: `${percent()}%` }}
            />
          </div>
        </Show>
      </div>
      <div class="h-5" aria-hidden="true" />
    </DockTray>
  )
}
