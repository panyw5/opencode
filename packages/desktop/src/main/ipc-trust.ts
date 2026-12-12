import { BrowserWindow, type IpcMainInvokeEvent } from "electron"

export function trustedRendererWindow(event: IpcMainInvokeEvent) {
  if (event.sender.isDestroyed() || !event.senderFrame || event.senderFrame !== event.sender.mainFrame) return null
  const url = event.senderFrame.url.split(/[?#]/, 1)[0]
  const dev = process.env.ELECTRON_RENDERER_URL
  if (url !== "oc://renderer/index.html" && !(dev && url === new URL("index.html", dev).href)) return null
  return BrowserWindow.fromWebContents(event.sender)
}
