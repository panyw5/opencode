export type Point = { x: number; y: number }
export type Shape = "line" | "rectangle" | "ellipse" | "arrow"
export type Mark = { start: Point; color: string; size: number } & (
  | { tool: Shape; end: Point }
  | { tool: "text"; text: string }
  | { tool: "number"; number: number }
)

export function imagePoint(canvas: HTMLCanvasElement, event: PointerEvent) {
  const rect = canvas.getBoundingClientRect()
  return {
    x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)) * canvas.width,
    y: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)) * canvas.height,
  }
}

export function drawMark(ctx: CanvasRenderingContext2D, mark: Mark) {
  const {
    start: { x, y },
    size,
    color,
  } = mark
  ctx.save()
  ctx.lineWidth = size
  ctx.lineCap = ctx.lineJoin = "round"
  ctx.strokeStyle = ctx.fillStyle = color
  ctx.beginPath()
  if (mark.tool === "number") {
    const radius = 5 * size
    const cx = Math.max(radius, Math.min(x, ctx.canvas.width - radius))
    const cy = Math.max(radius, Math.min(y, ctx.canvas.height - radius))
    ctx.arc(cx, cy, radius, 0, Math.PI * 2)
    ctx.fill()
    ctx.fillStyle = "white"
    ctx.font = `bold ${6 * size}px sans-serif`
    ctx.textAlign = "center"
    ctx.textBaseline = "middle"
    ctx.fillText(String(mark.number), cx, cy, radius * 1.7)
  } else if (mark.tool === "text") {
    ctx.font = `bold ${size * 8}px sans-serif`
    ctx.textBaseline = "top"
    ctx.strokeStyle = "white"
    const left = Math.max(0, Math.min(x, ctx.canvas.width - ctx.measureText(mark.text).width))
    const top = Math.min(y, ctx.canvas.height - size * 9)
    ctx.strokeText(mark.text, left, top, ctx.canvas.width)
    ctx.fillText(mark.text, left, top, ctx.canvas.width)
  } else {
    const dx = mark.end.x - x
    const dy = mark.end.y - y
    if (mark.tool === "rectangle") ctx.rect(x, y, dx, dy)
    else if (mark.tool === "ellipse") {
      ctx.ellipse(x + dx / 2, y + dy / 2, Math.abs(dx / 2), Math.abs(dy / 2), 0, 0, 2 * Math.PI)
    } else {
      ctx.moveTo(x, y)
      ctx.lineTo(mark.end.x, mark.end.y)
      if (mark.tool === "arrow") {
        ctx.translate(mark.end.x, mark.end.y)
        ctx.rotate(Math.atan2(dy, dx))
        const head = Math.min(5 * size, Math.hypot(dx, dy) * 0.5)
        ctx.moveTo(-head, -head / 2)
        ctx.lineTo(0, 0)
        ctx.lineTo(-head, head / 2)
      }
    }
    ctx.stroke()
  }
  ctx.restore()
}
