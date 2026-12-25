import { ipcMain, type BrowserWindow } from "electron"
import type { QuitConfirmView } from "../preload/types"
import { trustedRendererWindow } from "./ipc-trust"
import { write as writeLog } from "./logging"
type Pending = {
  ack: () => void
  answer: (confirmed: boolean) => void
}
const pending = new Map<string, Pending>()
let sequence = 0
let registered = false
export function registerQuitConfirmIpc() {
  if (registered) return
  registered = true
  ipcMain.handle("quit-confirm-ack", (event, id: unknown) => {
    if (!trustedRendererWindow(event) || typeof id !== "string") return
    writeLog("lifecycle", `quit confirm renderer ack id=${id} known=${pending.has(id)}`)
    pending.get(id)?.ack()
  })
  ipcMain.handle("quit-confirm-answer", (event, id: unknown, confirmed: unknown) => {
    if (!trustedRendererWindow(event) || typeof id !== "string") return
    writeLog("lifecycle", `quit confirm renderer answer id=${id} confirmed=${confirmed === true} known=${pending.has(id)}`)
    pending.get(id)?.answer(confirmed === true)
  })
}
/**
 * Shows the quit confirmation inside the renderer. Resolves undefined when the
 * renderer cannot host it (no window, no ack in time, or the renderer went away),
 * so the caller can fall back to the native dialog.
 */
export function showRendererQuitConfirm(
  win: BrowserWindow | null | undefined,
  view: QuitConfirmView,
  options?: { ackTimeoutMs?: number },
): Promise<boolean | undefined> {
  if (!win || win.isDestroyed() || win.webContents.isDestroyed() || win.webContents.isCrashed()) {
    writeLog("lifecycle", "quit confirm renderer unavailable; no usable window")
    return Promise.resolve(undefined)
  }
  const id = `quit-${Date.now()}-${++sequence}`
  const contents = win.webContents
  return new Promise((resolve) => {
    let acked = false
    let settled = false
    const finish = (result: boolean | undefined, reason: string) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      pending.delete(id)
      contents.removeListener("destroyed", onGone)
      contents.removeListener("render-process-gone", onGone)
      writeLog("lifecycle", `quit confirm renderer finished id=${id} result=${String(result)} reason=${reason}`)
      if (result === undefined && !contents.isDestroyed()) contents.send("quit-confirm-dismiss", id)
      resolve(result)
    }
    const onGone = () => finish(undefined, "renderer-gone")
    const timer = setTimeout(() => {
      if (!acked) finish(undefined, "ack-timeout")
    }, options?.ackTimeoutMs ?? 1500)
    pending.set(id, {
      ack: () => {
        acked = true
      },
      answer: (confirmed) => finish(confirmed, "answered"),
    })
    contents.once("destroyed", onGone)
    contents.once("render-process-gone", onGone)
    if (win.isMinimized()) win.restore()
    if (!win.isVisible()) win.show()
    win.focus()
    writeLog("lifecycle", `quit confirm renderer request id=${id} groups=${view.groups.length}`)
    contents.send("quit-confirm-request", { id, view })
  })
}
