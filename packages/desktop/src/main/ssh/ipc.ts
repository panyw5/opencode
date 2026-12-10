import { app, ipcMain } from "electron"
import type { IpcMainInvokeEvent } from "electron"
import type { SshServerInput } from "../../preload/types"
import type { SshServersController } from "./servers"

export function registerSshIpcHandlers(controller: SshServersController) {
  const subscriptions = new Map<number, () => void>()
  const unsubscribe = (id: number) => {
    const off = subscriptions.get(id)
    if (!off) return
    off()
    subscriptions.delete(id)
  }

  app.once("will-quit", () => {
    subscriptions.forEach((off) => off())
    subscriptions.clear()
  })

  ipcMain.handle("ssh-servers-subscribe", (event) => {
    const id = event.sender.id
    if (subscriptions.has(id)) return
    subscriptions.set(
      id,
      controller.subscribe((payload) => {
        if (event.sender.isDestroyed()) {
          unsubscribe(id)
          return
        }
        event.sender.send("ssh-servers-event", payload)
      }),
    )
    event.sender.once("destroyed", () => unsubscribe(id))
  })
  ipcMain.handle("ssh-servers-unsubscribe", (event) => unsubscribe(event.sender.id))
  ipcMain.handle("ssh-servers-get-state", () => controller.getState())
  ipcMain.handle("ssh-servers-probe-host", (_event: IpcMainInvokeEvent, target: string) =>
    controller.probeHost(requireSshIpcString("target", target)),
  )
  ipcMain.handle("ssh-servers-probe-opencode", (_event: IpcMainInvokeEvent, target: string) =>
    controller.probeOpencode(requireSshIpcString("target", target)),
  )
  ipcMain.handle("ssh-servers-install-opencode", (_event: IpcMainInvokeEvent, target: string) =>
    controller.installOpencode(requireSshIpcString("target", target)),
  )
  ipcMain.handle("ssh-servers-add", (_event: IpcMainInvokeEvent, input: unknown, autoStart: boolean | undefined) =>
    controller.addServer(
      typeof input === "string" ? requireSshIpcString("target", input) : requireSshInput(input),
      autoStart ?? true,
    ),
  )
  ipcMain.handle("ssh-servers-update", (_event: IpcMainInvokeEvent, id: string, input: unknown) =>
    controller.updateServer(requireSshIpcString("server id", id), requireSshInput(input)),
  )
  ipcMain.handle("ssh-servers-test", (_event: IpcMainInvokeEvent, input: unknown) =>
    controller.testConnection(requireSshInput(input)),
  )
  ipcMain.handle("ssh-servers-stop", (_event: IpcMainInvokeEvent, id: string) =>
    controller.stopServer(requireSshIpcString("server id", id)),
  )
  ipcMain.handle("ssh-servers-stop-remote", (_event: IpcMainInvokeEvent, id: string) =>
    controller.stopRemote(requireSshIpcString("server id", id)),
  )
  ipcMain.handle("ssh-servers-restart-remote", (_event: IpcMainInvokeEvent, id: string) =>
    controller.restartRemote(requireSshIpcString("server id", id)),
  )
  ipcMain.handle("ssh-servers-home", (_event: IpcMainInvokeEvent, target: string) =>
    controller.homeDirectory(requireSshIpcString("target", target)),
  )
  ipcMain.handle("ssh-servers-remove", (_event: IpcMainInvokeEvent, id: string) =>
    controller.removeServer(requireSshIpcString("server id", id)),
  )
  ipcMain.handle("ssh-servers-start", (_event: IpcMainInvokeEvent, id: string) =>
    controller.startServer(requireSshIpcString("server id", id)),
  )
  ipcMain.handle("ssh-servers-list-directory", (_event: IpcMainInvokeEvent, target: string, path: string) =>
    controller.listRemoteDirectory(requireSshIpcString("target", target), requireSshIpcString("path", path)),
  )
  ipcMain.handle("ssh-servers-validate-directory", (_event: IpcMainInvokeEvent, target: string, path: string) =>
    controller.validateRemoteDirectory(requireSshIpcString("target", target), requireSshIpcString("path", path)),
  )
}

function requireSshInput(value: unknown): SshServerInput {
  if (!value || typeof value !== "object") throw new Error("Missing SSH server input")
  const record = value as Record<string, unknown>
  const optionalString = (key: string) => {
    const item = record[key]
    if (item === undefined || item === null) return undefined
    if (typeof item !== "string") throw new Error(`Invalid SSH server field: ${key}`)
    return item
  }
  const optionalStringList = (key: string) => {
    const item = record[key]
    if (item === undefined || item === null) return undefined
    if (!Array.isArray(item) || item.some((entry) => typeof entry !== "string"))
      throw new Error(`Invalid SSH server field: ${key}`)
    return item as string[]
  }
  const optionalBoolean = (key: string) => {
    const item = record[key]
    if (item === undefined) return undefined
    if (typeof item !== "boolean") throw new Error(`Invalid SSH server field: ${key}`)
    return item
  }
  return {
    target: requireSshIpcString("target", record.target),
    name: optionalString("name"),
    identityFile: optionalString("identityFile"),
    sshOptions: optionalStringList("sshOptions"),
    autoStart: optionalBoolean("autoStart") ?? true,
    injectAuth: optionalBoolean("injectAuth"),
  }
}

function requireSshIpcString(name: string, value: unknown) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Missing SSH IPC string: ${name}`)
  }
  return value
}
