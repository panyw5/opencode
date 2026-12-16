import { createEffect, createMemo, createSignal, onCleanup, untrack } from "solid-js"
import { createPermissionReconciler } from "./permission-reconciler"
import { permissionRequestNotFound } from "@/pages/session/composer/session-question-dock-helpers"
import { createStore, produce } from "solid-js/store"
import { createSimpleContext } from "@opencode-ai/ui/context"
import type { PermissionRequest } from "@opencode-ai/sdk/v2/client"
import { Persist, persisted } from "@/utils/persist"
import { useGlobalSDK } from "@/context/global-sdk"
import { useLanguage } from "@/context/language"
import { showToast } from "@opencode-ai/ui/toast"
import { useGlobalSync } from "./global-sync"
import { useParams } from "@solidjs/router"
import { decode64 } from "@/utils/base64"
import {
  acceptKey,
  directoryAcceptKey,
  isDirectoryAutoAccepting,
  autoRespondsPermission,
} from "./permission-auto-respond"
import { useServer } from "./server"
import { domainFromDirectory, mainDomain, type DomainId } from "@/pages/layout/extra-agents"

type Reply = {
  sessionID: string
  permissionID: string
  response: "once" | "always" | "reject"
  directory: string
}

function isNonAllowRule(rule: unknown) {
  if (!rule) return false
  if (typeof rule === "string") return rule !== "allow"
  if (typeof rule !== "object") return false
  if (Array.isArray(rule)) return false

  for (const action of Object.values(rule)) {
    if (action !== "allow") return true
  }

  return false
}

function hasPermissionPromptRules(permission: unknown) {
  if (!permission) return false
  if (typeof permission === "string") return permission !== "allow"
  if (typeof permission !== "object") return false
  if (Array.isArray(permission)) return false

  const config = permission as Record<string, unknown>
  return Object.values(config).some(isNonAllowRule)
}

export const { use: usePermission, provider: PermissionProvider } = createSimpleContext({
  name: "Permission",
  init: () => {
    const params = useParams()
    const globalSDK = useGlobalSDK()
    const language = useLanguage()
    const globalSync = useGlobalSync()
    const server = useServer()

    const currentDomain = createMemo(() => server.domain)

    const permissionsEnabled = createMemo(() => {
      const directory = decode64(params.dir)
      if (!directory) return false
      const [store] = globalSync.child(directory)
      return hasPermissionPromptRules(store.config.permission)
    })

    const [store, setStore, _, ready] = persisted(
      {
        ...Persist.global("permission", ["permission.v3", "permission.v4"]),
        migrate(value) {
          if (!value || typeof value !== "object" || Array.isArray(value)) {
            return { byDomain: { [mainDomain]: {} as Record<string, boolean> } }
          }

          const data = value as Record<string, unknown>
          if ("byDomain" in data) return value

          const autoAccept =
            "autoAccept" in data && typeof data.autoAccept === "object" && !Array.isArray(data.autoAccept)
              ? (data.autoAccept as Record<string, boolean>)
              : "autoAcceptEdits" in data &&
                  typeof data.autoAcceptEdits === "object" &&
                  !Array.isArray(data.autoAcceptEdits)
                ? (data.autoAcceptEdits as Record<string, boolean>)
                : {}

          return { byDomain: { [mainDomain]: autoAccept } }
        },
      },
      createStore({
        byDomain: { [mainDomain]: {} as Record<string, boolean> } as Partial<Record<DomainId, Record<string, boolean>>>,
      }),
    )

    const domainAutoAccept = (directory?: string) => store.byDomain[directory ? domainFromDirectory(directory) : currentDomain()] ?? {}

    // When config has permission: "allow", auto-enable directory-level auto-accept
    createEffect(() => {
      if (!ready()) return
      const directory = decode64(params.dir)
      if (!directory) return
      const domain = currentDomain()
      const [childStore] = globalSync.child(directory)
      const perm = childStore.config.permission
      if (typeof perm === "string" && perm === "allow") {
        const key = directoryAcceptKey(directory)
        const autoAccept = store.byDomain[domain] ?? {}
        if (autoAccept[key] === undefined) {
          setStore(
            produce((draft) => {
              if (!draft.byDomain[domain]) {
                draft.byDomain[domain] = {}
              }
              draft.byDomain[domain]![key] = true
            }),
          )
        }
      }
    })

    const interactions = globalSync.interactions
    const [revision, changed] = createSignal(0)
    const replies = createPermissionReconciler({ changed: () => changed(n => n + 1) })
    let disposed = false
    onCleanup(() => {
      disposed = true
      replies.dispose()
    })
    const key = (directory: string, sessionID: string, id: string) => {
      const scope = interactions.identity(directory)
      return scope && JSON.stringify([scope, sessionID, id])
    }
    function replyState(request: PermissionRequest, directory: string) {
      revision()
      const id = key(directory, request.sessionID, request.id)
      return id ? replies.state(id) : "manual"
    }
    function refresh(directory: string) {
      void interactions.refresh(directory, true).catch(() => console.warn("[permission-sync] refresh failed"))
    }
    async function respond(input: Reply, automatic = false) {
      const { directory, sessionID, permissionID } = input
      const id = key(directory, sessionID, permissionID)
      if (!id) throw new Error("Permission backend unavailable")
      const current = () => !disposed && key(directory, sessionID, permissionID) === id
      const client = globalSDK.forDomain(domainFromDirectory(directory)).client
      console.debug(`[permission-sync] submit session=${sessionID} request=${permissionID} automatic=${automatic}`)
      try {
        await replies.respond(id, automatic, async signal => {
          try {
            await client.permission.respond(input, { signal, throwOnError: true })
          } catch (error) {
            if (!permissionRequestNotFound(error, permissionID)) throw error
            if (current() && !automatic) showToast({ title: language.t("session.permission.alreadySettled") })
          }
        })
        if (current()) interactions.finish(directory, "permission", sessionID, permissionID)
      } finally {
        if (current()) refresh(directory)
      }
    }

    function isAutoAccepting(sessionID: string, directory?: string) {
      const session = directory ? globalSync.child(directory, { bootstrap: false })[0].session : []
      return autoRespondsPermission(domainAutoAccept(directory), session, { sessionID }, directory)
    }

    function isAutoAcceptingDirectory(directory: string) {
      return isDirectoryAutoAccepting(domainAutoAccept(directory), directory)
    }

    // Observe the same list for bootstrap, recovery, live delivery and policy changes.
    createEffect(() => {
      if (!ready()) return
      for (const directory of interactions.loaded()) {
        const child = interactions.pending(directory)
        if (!child || !interactions.identity(directory)) continue
        for (const requests of Object.values(child.permission)) {
          for (const request of requests ?? []) {
            if (replyState(request, directory) !== "manual") continue
            if (!autoRespondsPermission(domainAutoAccept(directory), child.session, request, directory)) continue
            const { id: permissionID, sessionID } = request
            untrack(() => void respond({ directory, sessionID, permissionID, response: "once" }, true)
              .catch(() => console.warn(`[permission-sync] automatic reply failed session=${sessionID} request=${permissionID}`)))
          }
        }
      }
    })
    onCleanup(globalSDK.listenAll(({name, details, domain}) => {
      if (details.type !== "permission.replied" || domainFromDirectory(name) !== domain) return
      const id = key(name, details.properties.sessionID, details.properties.requestID)
      if (id) replies.finish(id)
    }))

    function enableDirectory(directory: string) {
      const domain = domainFromDirectory(directory)
      const key = directoryAcceptKey(directory)
      setStore(
        produce((draft) => {
          if (!draft.byDomain[domain]) {
            draft.byDomain[domain] = {}
          }
          draft.byDomain[domain]![key] = true
        }),
      )

      refresh(directory)
    }

    function disableDirectory(directory: string) {
      const domain = domainFromDirectory(directory)
      const key = directoryAcceptKey(directory)
      setStore(
        produce((draft) => {
          if (!draft.byDomain[domain]) {
            draft.byDomain[domain] = {}
          }
          draft.byDomain[domain]![key] = false
        }),
      )
    }

    function enable(sessionID: string, directory: string) {
      const domain = domainFromDirectory(directory)
      const key = acceptKey(sessionID, directory)
      setStore(
        produce((draft) => {
          if (!draft.byDomain[domain]) {
            draft.byDomain[domain] = {}
          }
          draft.byDomain[domain]![key] = true
          delete draft.byDomain[domain]![sessionID]
        }),
      )

      refresh(directory)
    }

    function disable(sessionID: string, directory?: string) {
      const domain = directory ? domainFromDirectory(directory) : currentDomain()
      const key = directory ? acceptKey(sessionID, directory) : sessionID
      setStore(
        produce((draft) => {
          if (!draft.byDomain[domain]) {
            draft.byDomain[domain] = {}
          }
          draft.byDomain[domain]![key] = false
          if (!directory) return
          delete draft.byDomain[domain]![sessionID]
        }),
      )
    }

    return {
      ready,
      respond,
      replyState,
      autoResponds(permission: PermissionRequest, directory?: string) {
        return !!directory && replyState(permission, directory) === "auto-pending"
      },
      isAutoAccepting,
      isAutoAcceptingDirectory,
      toggleAutoAccept(sessionID: string, directory: string) {
        if (isAutoAccepting(sessionID, directory)) {
          disable(sessionID, directory)
          return
        }

        enable(sessionID, directory)
      },
      toggleAutoAcceptDirectory(directory: string) {
        if (isAutoAcceptingDirectory(directory)) {
          disableDirectory(directory)
          return
        }
        enableDirectory(directory)
      },
      enableAutoAccept(sessionID: string, directory: string) {
        if (isAutoAccepting(sessionID, directory)) return
        enable(sessionID, directory)
      },
      disableAutoAccept(sessionID: string, directory?: string) {
        disable(sessionID, directory)
      },
      permissionsEnabled,
      isPermissionAllowAll(directory: string) {
        const [childStore] = globalSync.child(directory)
        const perm = childStore.config.permission
        return typeof perm === "string" && perm === "allow"
      },
    }
  },
})
