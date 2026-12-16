import { createEffect, createSignal, For, on, Show } from "solid-js"
import { useI18n } from "../context/i18n"
import { Button } from "./button"
import { drawMark, imagePoint, type Mark, type Point, type Shape } from "./image-annotation"

const icons = {
  line: "M4 20 20 4",
  rectangle: "M3 5H21V19H3Z",
  ellipse: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0",
  arrow: "M4 20 20 4M9 4H20V15",
  text: "M4 7V4H20V7M12 4V20M8 20H16",
  number: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M10 9l2-2v10",
  undo: "M9 4 4 9l5 5M4 9h10a6 6 0 0 1 0 12h-4",
  redo: "M15 4l5 5-5 5M20 9H10a6 6 0 0 0 0 12h4",
}

type History = { marks: Mark[]; cursor: number }

export function createImageEditor(id: () => string, src: () => string | undefined) {
  const i18n = useI18n()
  const histories = new Map<string, History>()
  const [history, setHistory] = createSignal<History>({ marks: [], cursor: 0 })
  const [image, setImage] = createSignal<HTMLImageElement>()
  const [tool, setTool] = createSignal<Mark["tool"]>()
  const [color, setColor] = createSignal("#e32938")
  const [draft, setDraft] = createSignal<Extract<Mark, { tool: Shape }>>()
  const [text, setText] = createSignal<{ start: Point; size: number; color: string }>()
  const [error, setError] = createSignal(false)
  let pointer: number | undefined
  let input: HTMLInputElement | undefined

  function cancel() {
    pointer = undefined
    setDraft(undefined)
    setText(undefined)
  }

  createEffect(
    on([id, src], ([key, url], previous) => {
      cancel()
      if (url !== previous?.[1]) setImage(undefined)
      setError(false)
      setHistory(histories.get(key) ?? { marks: [], cursor: 0 })
    }),
  )

  function update(cursor: number, marks = history().marks) {
    if (cursor < 0 || cursor > marks.length) return
    histories.set(id(), setHistory({ marks, cursor }))
  }

  function add(mark: Mark) {
    const { marks, cursor } = history()
    update(cursor + 1, [...marks.slice(0, cursor), mark])
  }

  function commitText() {
    const pending = text()
    const value = input?.value.trim()
    setText(undefined)
    if (pending && value) add({ ...pending, tool: "text", text: value })
  }

  function start(event: PointerEvent & { currentTarget: HTMLCanvasElement }) {
    event.stopPropagation()
    const mode = tool()
    if (!mode || event.button !== 0 || pointer !== undefined || !event.isPrimary) return
    commitText()
    const canvas = event.currentTarget
    const base = {
      start: imagePoint(canvas, event),
      size: Math.min(
        (canvas.width / canvas.getBoundingClientRect().width) * 3,
        Math.min(canvas.width, canvas.height) / 12,
      ),
      color: color(),
    }
    if (mode === "text") {
      event.preventDefault()
      return setText(base)
    }
    if (mode === "number") {
      const count = history()
        .marks.slice(0, history().cursor)
        .filter((mark) => mark.tool === "number").length
      return add({ ...base, tool: mode, number: count + 1 })
    }
    canvas.setPointerCapture(event.pointerId)
    pointer = event.pointerId
    setDraft({ ...base, tool: mode, end: base.start })
  }

  function drag(event: PointerEvent & { currentTarget: HTMLCanvasElement }) {
    const item = draft()
    if (!item || event.pointerId !== pointer) return
    const end = imagePoint(event.currentTarget, event)
    if (event.type === "pointermove") {
      setDraft({ ...item, end })
      return
    }
    cancel()
    if (Math.hypot(end.x - item.start.x, end.y - item.start.y) >= item.size) add({ ...item, end })
  }

  function paint(ctx: CanvasRenderingContext2D) {
    const { cursor, marks } = history()
    for (let i = 0; i < cursor; i++) drawMark(ctx, marks[i])
  }

  function renderImage(consume: (canvas: HTMLCanvasElement) => void) {
    const original = image()
    if (!original) return
    setError(false)
    try {
      const canvas = document.createElement("canvas")
      canvas.width = original.naturalWidth
      canvas.height = original.naturalHeight
      const ctx = canvas.getContext("2d")!
      ctx.drawImage(original, 0, 0)
      paint(ctx)
      consume(canvas)
    } catch (err) {
      console.warn("[image-preview] export failed", err)
      setError(true)
    }
  }

  const overlay = () => (
    <Show when={image() && (tool() || history().cursor) ? image() : undefined} keyed>
      {(original) => {
        const width = original.naturalWidth
        const height = original.naturalHeight
        let canvas!: HTMLCanvasElement
        createEffect(() => {
          const ctx = canvas.getContext("2d")!
          ctx.clearRect(0, 0, width, height)
          paint(ctx)
          const item = draft()
          if (item) drawMark(ctx, item)
        })
        return (
          <div
            data-slot="image-annotation"
            style={{ width: `min(100%, ${(100 * width) / height}cqh)`, "aspect-ratio": `${width}/${height}` }}
          >
            <canvas
              ref={canvas}
              width={width}
              height={height}
              data-tool={tool()}
              onPointerDown={start}
              onPointerMove={drag}
              onPointerUp={drag}
              onLostPointerCapture={(event) => {
                if (pointer === event.pointerId) cancel()
              }}
            />
            <Show when={text()} keyed>
              {(pending) => (
                <input
                  ref={(el) => {
                    input = el
                    queueMicrotask(() => el.focus())
                  }}
                  aria-label={i18n.t("ui.imagePreview.text")}
                  placeholder={i18n.t("ui.imagePreview.text")}
                  style={{
                    left: `clamp(0px, ${(100 * pending.start.x) / width}%, 100% - 180px)`,
                    top: `clamp(0px, ${(100 * pending.start.y) / height}%, 100% - 34px)`,
                  }}
                  onPointerDown={(event) => event.stopPropagation()}
                  onBlur={commitText}
                  onKeyDown={(event) => {
                    event.stopPropagation()
                    if (event.isComposing) return
                    if (event.key === "Enter") commitText()
                    if (event.key === "Escape") cancel()
                  }}
                />
              )}
            </Show>
          </div>
        )
      }}
    </Show>
  )

  const toolbar = () => (
    <>
      <div data-slot="image-preview-controls">
        <Button
          icon="pencil-line"
          size="small"
          variant="ghost"
          aria-pressed={!!tool()}
          data-action="image-preview-edit"
          disabled={!image()}
          onClick={() => {
            cancel()
            setTool(tool() ? undefined : "arrow")
          }}
        >
          {i18n.t("ui.imagePreview.edit")}
        </Button>
      </div>
      <Show when={tool()}>
        <div data-slot="image-preview-controls" data-annotations="">
          <For each={Object.keys(icons) as (keyof typeof icons)[]}>
            {(key) => (
              <Button
                size="small"
                variant="ghost"
                data-action={`image-preview-${key}`}
                aria-label={i18n.t(`ui.imagePreview.${key}`)}
                title={i18n.t(`ui.imagePreview.${key}`)}
                aria-pressed={key === "undo" || key === "redo" ? undefined : tool() === key}
                disabled={
                  key === "undo" ? !history().cursor : key === "redo" && history().cursor === history().marks.length
                }
                onClick={() => {
                  cancel()
                  if (key === "undo" || key === "redo") return update(history().cursor + (key === "undo" ? -1 : 1))
                  setTool(key)
                }}
              >
                <svg
                  aria-hidden="true"
                  width="18"
                  height="18"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.8"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                >
                  <path d={icons[key]} />
                </svg>
              </Button>
            )}
          </For>
          <div data-slot="annotation-colors" role="group" aria-label={i18n.t("ui.imagePreview.color")}>
            <For each={["#e32938", "#1764d8", "#008659", "#212121"]}>
              {(value) => (
                <button
                  type="button"
                  aria-label={`${i18n.t("ui.imagePreview.color")} ${value}`}
                  aria-pressed={color() === value}
                  onClick={() => setColor(value)}
                >
                  <span style={{ background: value }} />
                </button>
              )}
            </For>
          </div>
        </div>
      </Show>
      <Show when={error()}>
        <span role="alert">{i18n.t("ui.imagePreview.exportError")}</span>
      </Show>
    </>
  )

  return {
    overlay,
    toolbar,
    setImage,
    ready: () => !!image(),
    renderImage,
    setError,
    edited: () => history().cursor > 0,
    escape(event: KeyboardEvent) {
      if (!text() && !draft() && !tool()) return
      event.preventDefault()
      if (!text() && !draft()) setTool(undefined)
      cancel()
    },
  }
}
