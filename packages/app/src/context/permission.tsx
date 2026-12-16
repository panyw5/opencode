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
  directoryApprovalMode,
  autoRespondsPermission,
  delegationGranted,
  hidePermissionPrompt,
  resolveApprovalMode,
  type ApprovalMode,
  type ApprovalSettings,
  type DelegationGrants,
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
            return { byDomain: { [mainDomain]: {} as ApprovalSettings } }
          }

          const data = value as Record<string, unknown>
          if ("byDomain" in data) return value

          const autoAccept =
            "autoAccept" in data && typeof data.autoAccept === "object" && !Array.isArray(data.autoAccept)
              ? (data.autoAccept as ApprovalSettings)
              : "autoAcceptEdits" in data &&
                  typeof data.autoAcceptEdits === "object" &&
                  !Array.isArray(data.autoAcceptEdits)
                ? (data.autoAcceptEdits as ApprovalSettings)
                : {}

          return { byDomain: { [mainDomain]: autoAccept } }
        },
      },
      createStore({
        // Values are approval modes; legacy booleans map true -> auto-internal, false -> user on read.
        byDomain: { [mainDomain]: {} as ApprovalSettings } as Partial<Record<DomainId, ApprovalSettings>>,
      }),
    )

    const interactions = globalSync.interactions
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
              draft.byDomain[domain]![key] = "auto-internal"
            }),
          )
        }
      }
    })

    // Per-delegation grants live in memory only. Delegation ids are unique per
    // execution, so a grant can never match a later delegation; idle sessions drop theirs.
    const [grants, setGrants] = createStore<Record<string, DelegationGrants>>({})
    const grantsFor = (directory: string) => grants[interactions.identity(directory) ?? directory]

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

    function sessionsOf(directory?: string) {
      return directory ? globalSync.child(directory, { bootstrap: false })[0].session : []
    }

    function mode(sessionID: string | undefined, directory: string): ApprovalMode {
      if (!sessionID) return directoryApprovalMode(domainAutoAccept(directory), directory)
      return resolveApprovalMode(domainAutoAccept(directory), sessionsOf(directory), sessionID, directory)
    }

    function isAutoAccepting(sessionID: string, directory?: string) {
      if (!directory) return resolveApprovalMode(domainAutoAccept(), [], sessionID) !== "user"
      return mode(sessionID, directory) !== "user"
    }

    function isAutoAcceptingDirectory(directory: string) {
      return mode(undefined, directory) !== "user"
    }

    function willAutoReply(request: PermissionRequest, directory: string) {
      const child = interactions.pending(directory)
      return !!(ready() && child && interactions.identity(directory) &&
        autoRespondsPermission(domainAutoAccept(directory), child.session, request, directory, grantsFor(directory)))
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
            if (!willAutoReply(request, directory)) continue
            const { id: permissionID, sessionID } = request
            console.debug(
              `[permission-sync] auto reply session=${sessionID} request=${permissionID} permission=${request.permission} delegation=${request.delegation?.id ?? "none"} mode=${resolveApprovalMode(domainAutoAccept(directory), child.session, sessionID, directory)}`,
            )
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
    onCleanup(globalSDK.listenAll(({ name, details }) => {
      if (details.type !== "session.idle") return
      const scope = interactions.identity(name) ?? name
      const sessionID = details.properties.sessionID
      const stale = Object.entries(grants[scope] ?? {}).filter(([, grant]) => grant?.sessionID === sessionID)
      if (!stale.length) return
      console.debug(`[permission-sync] delegation grants expired session=${sessionID} count=${stale.length}`)
      setGrants(produce((draft) => {
        for (const [id] of stale) delete draft[scope]?.[id]
      }))
    }))

    function setMode(sessionID: string | undefined, directory: string, next: ApprovalMode) {
      const domain = domainFromDirectory(directory)
      const key = sessionID ? acceptKey(sessionID, directory) : directoryAcceptKey(directory)
      console.debug(`[permission-sync] approval mode session=${sessionID ?? "*"} mode=${next}`)
      setStore(
        produce((draft) => {
          if (!draft.byDomain[domain]) {
            draft.byDomain[domain] = {}
          }
          draft.byDomain[domain]![key] = next
          if (sessionID) delete draft.byDomain[domain]![sessionID]
        }),
      )
      // Pending requests are re-evaluated by the effect above; refresh catches anything missed.
      if (next !== "user") refresh(directory)
    }

    function grantDelegation(request: PermissionRequest, directory: string) {
      const delegation = request.delegation
      if (!delegation || delegation.id.startsWith("dlg_unbound_")) return false
      const scope = interactions.identity(directory) ?? directory
      console.debug(
        `[permission-sync] delegation granted session=${request.sessionID} advisor=${delegation.advisor} delegation=${delegation.id}`,
      )
      setGrants(produce((draft) => {
        draft[scope] ??= {}
        draft[scope]![delegation.id] = { sessionID: request.sessionID, advisor: delegation.advisor }
      }))
      refresh(directory)
      return true
    }

    return {
      ready,
      respond,
      replyState,
      autoResponds(permission: PermissionRequest, directory?: string) {
        return !!directory && hidePermissionPrompt(replyState(permission, directory), () => willAutoReply(permission, directory))
      },
      isAutoAccepting,
      isAutoAcceptingDirectory,
      mode,
      setMode,
      grantDelegation,
      isDelegationGranted(request: PermissionRequest, directory: string) {
        return delegationGranted(grantsFor(directory), request)
      },
      // The legacy toggle and its shortcut flip between user and auto-internal.
      toggleAutoAccept(sessionID: string, directory: string) {
        setMode(sessionID, directory, isAutoAccepting(sessionID, directory) ? "user" : "auto-internal")
      },
      toggleAutoAcceptDirectory(directory: string) {
        setMode(undefined, directory, isAutoAcceptingDirectory(directory) ? "user" : "auto-internal")
      },
      enableAutoAccept(sessionID: string, directory: string) {
        if (isAutoAccepting(sessionID, directory)) return
        setMode(sessionID, directory, "auto-internal")
      },
      disableAutoAccept(sessionID: string, directory?: string) {
        if (directory) return setMode(sessionID, directory, "user")
        const domain = currentDomain()
        setStore(
          produce((draft) => {
            if (!draft.byDomain[domain]) draft.byDomain[domain] = {}
            draft.byDomain[domain]![sessionID] = "user"
          }),
        )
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
