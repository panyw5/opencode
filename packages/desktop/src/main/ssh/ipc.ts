import { app, dialog, ipcMain } from "electron"
import { randomUUID } from "node:crypto"
import type { IpcMainInvokeEvent } from "electron"
import type { SshServerInput } from "../../preload/types"
import type { SshServersController } from "./servers"
import { trustedRendererWindow } from "../ipc-trust"
import { write as writeLog } from "../logging"
import type { createManagedSshKeys } from "./keys"
import { normalizeSshOptions, parseSshTarget } from "./exec"
import { openInteractiveSsh, type Ask } from "./interactive"
import { installSshPublicKey } from "./authorized-keys"

export function registerSshIpcHandlers(controller: SshServersController, keys: ReturnType<typeof createManagedSshKeys>) {
  const handle: typeof ipcMain.handle = (channel, listener) => {
    ipcMain.handle(channel, (event, ...args) => {
      if (!trustedRendererWindow(event)) {
        writeLog("ssh", `rejected IPC channel=${channel}`)
        throw new Error("Untrusted SSH IPC sender")
      }
      return listener(event, ...args)
    })
  }
  const subscriptions = new Map<number, () => void>()
  const prompts = new Map<string, { owner: number; kind: "host" | "password"; finish(answer: string | boolean | null): void }>()
  const active = new Map<number, AbortController>()
  const authenticate = async <T>(event: IpcMainInvokeEvent, value: unknown, action: (input: SshServerInput, master: Awaited<ReturnType<typeof openInteractiveSsh>>) => Promise<T>, retain = false) => {
    const input = requireSshInput(value)
    const target = parseSshTarget(input.target)
    if (!target) throw new Error("Invalid SSH target")
    const owner = event.sender
    if (active.has(owner.id)) throw new Error("Another SSH authentication is in progress")
    const abort = new AbortController()
    const cancel = () => abort.abort()
    const navigate = (_: unknown, _url: string, isInPlace: boolean, isMainFrame: boolean) => {
      if (isMainFrame && !isInPlace) cancel()
    }
    active.set(owner.id, abort)
    owner.once("destroyed", cancel)
    owner.on("did-start-navigation", navigate)
    const ask: Ask = (kind, fingerprint) => new Promise((resolve) => {
      if (abort.signal.aborted || !trustedRendererWindow(event)) return resolve(null)
      const id = randomUUID()
      const finish = (answer: string | boolean | null) => {
        clearTimeout(timer)
        abort.signal.removeEventListener("abort", rejectPrompt)
        prompts.delete(id)
        resolve(answer)
      }
      const rejectPrompt = () => finish(null)
      const timer = setTimeout(rejectPrompt, 120_000)
      abort.signal.addEventListener("abort", rejectPrompt, { once: true })
      prompts.set(id, { owner: owner.id, kind, finish })
      owner.send("ssh-auth-prompt", { id, kind, fingerprint, target: target.raw })
    })
    let master: Awaited<ReturnType<typeof openInteractiveSsh>> | undefined
    let keep = false
    try {
      writeLog("ssh", `interactive auth started target=${target.raw}`)
      master = await openInteractiveSsh({ ...target, sshOptions: normalizeSshOptions(input.sshOptions) }, ask, abort.signal)
      const result = await action(input, master)
      keep = retain
      return result
    } finally {
      if (!keep) await master?.close().catch(() => undefined)
      active.delete(owner.id)
      if (!owner.isDestroyed()) {
        owner.off("destroyed", cancel)
        owner.off("did-start-navigation", navigate)
      }
      writeLog("ssh", `interactive auth finished retained=${keep}`)
    }
  }
  handle("ssh-auth-answer", (event, id: unknown, answer: unknown) => {
    const prompt = typeof id === "string" ? prompts.get(id) : undefined
    if (!prompt || prompt.owner !== event.sender.id) throw new Error("SSH prompt has expired")
    if (answer !== null && (prompt.kind === "host" ? typeof answer !== "boolean" : typeof answer !== "string" || answer.length > 4096 || /[\r\n\0]/.test(answer)))
      throw new Error("Invalid SSH prompt answer")
    prompt.finish(answer as string | boolean | null)
  })
  handle("ssh-connect-once", (event, input: unknown) => authenticate(event, input, (config, master) =>
    controller.connectOnce(config, { ...master, target: { ...master.target, onceId: randomUUID() } }), true))
  handle("ssh-keys-list", () => keys.list())
  handle("ssh-keys-generate", (_event, label: unknown) => keys.generate(requireSshIpcString("key label", label)))
  handle("ssh-keys-remove", (_event, raw: unknown) => {
    const id = requireSshIpcString("key ID", raw)
    if (controller.usesKey(id)) throw new Error("This key is used by a saved SSH server")
    return keys.remove(id)
  })
  handle("ssh-keys-install", async (event, input: unknown, raw: unknown) => {
    const key = keys.get(requireSshIpcString("key ID", raw))
    return authenticate(event, input, async (config, master) => {
      const win = trustedRendererWindow(event)
      if (!win) throw new Error("SSH installation window closed")
      const confirmation = await dialog.showMessageBox(win, {
        type: "warning", buttons: ["Cancel", "Install public key"], defaultId: 0, cancelId: 0,
        message: `Install public key on ${config.target}?`, detail: `${key.label} · ${key.fingerprint}`,
      })
      if (confirmation.response !== 1 || !trustedRendererWindow(event)) throw new Error("Public key installation cancelled")
      return installSshPublicKey(master.target, key.publicKey, keys.identity(key.id))
    })
  })
  const unsubscribe = (id: number) => {
    const off = subscriptions.get(id)
    if (!off) return
    off()
    subscriptions.delete(id)
  }

  app.once("will-quit", () => {
    active.forEach((abort) => abort.abort())
    subscriptions.forEach((off) => off())
    subscriptions.clear()
  })

  handle("ssh-servers-subscribe", (event) => {
    const id = event.sender.id
    if (subscriptions.has(id)) return
    subscriptions.set(
      id,
      controller.subscribe((payload) => {
        if (!trustedRendererWindow(event)) {
          unsubscribe(id)
          return
        }
        event.sender.send("ssh-servers-event", payload)
      }),
    )
    event.sender.once("destroyed", () => unsubscribe(id))
  })
  handle("ssh-servers-unsubscribe", (event) => unsubscribe(event.sender.id))
  handle("ssh-servers-get-state", () => controller.getState())
  handle("ssh-servers-probe-host", (_event: IpcMainInvokeEvent, target: string) =>
    controller.probeHost(requireSshIpcString("target", target)),
  )
  handle("ssh-servers-probe-opencode", (_event: IpcMainInvokeEvent, target: string) =>
    controller.probeOpencode(requireSshIpcString("target", target)),
  )
  handle("ssh-servers-install-opencode", (_event: IpcMainInvokeEvent, target: string) =>
    controller.installOpencode(requireSshIpcString("target", target)),
  )
  handle("ssh-servers-add", (_event: IpcMainInvokeEvent, input: unknown, autoStart: boolean | undefined) =>
    controller.addServer(
      typeof input === "string" ? requireSshIpcString("target", input) : requireSshInput(input),
      autoStart ?? true,
    ),
  )
  handle("ssh-servers-update", (_event: IpcMainInvokeEvent, id: string, input: unknown) =>
    controller.updateServer(requireSshIpcString("server id", id), requireSshInput(input)),
  )
  handle("ssh-servers-test", (_event: IpcMainInvokeEvent, input: unknown) =>
    controller.testConnection(requireSshInput(input)),
  )
  handle("ssh-servers-stop", (_event: IpcMainInvokeEvent, id: string) =>
    controller.stopServer(requireSshIpcString("server id", id)),
  )
  handle("ssh-servers-stop-remote", (_event: IpcMainInvokeEvent, id: string) =>
    controller.stopRemote(requireSshIpcString("server id", id)),
  )
  handle("ssh-servers-restart-remote", (_event: IpcMainInvokeEvent, id: string) =>
    controller.restartRemote(requireSshIpcString("server id", id)),
  )
  handle("ssh-servers-home", (_event: IpcMainInvokeEvent, target: string) =>
    controller.homeDirectory(requireSshIpcString("target", target)),
  )
  handle("ssh-servers-remove", (_event: IpcMainInvokeEvent, id: string) =>
    controller.removeServer(requireSshIpcString("server id", id)),
  )
  handle("ssh-servers-start", (_event: IpcMainInvokeEvent, id: string) =>
    controller.startServer(requireSshIpcString("server id", id)),
  )
  handle("ssh-servers-list-directory", (_event: IpcMainInvokeEvent, target: string, path: string) =>
    controller.listRemoteDirectory(requireSshIpcString("target", target), requireSshIpcString("path", path)),
  )
  handle("ssh-servers-validate-directory", (_event: IpcMainInvokeEvent, target: string, path: string) =>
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
    identityKeyId: optionalString("identityKeyId"),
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
