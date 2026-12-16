import { Button } from "@opencode-ai/ui/button"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { Select } from "@opencode-ai/ui/select"
import { createEffect, createMemo, on, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { DirectoryInput } from "@/components/directory-input"
import { DialogSelectDirectory, displayToAbsolute } from "@/components/dialog-select-directory"
import { DialogSettings } from "@/components/dialog-settings"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import { ServerConnection, useServer } from "@/context/server"
import { createSshServersState, waitForSshServerReady } from "@/ssh/state"
import { sshConnectionKey, sshServerLabel } from "@/ssh/target"
import type { SshServerItem } from "@/ssh/types"

const LOCAL = "local"
const MANAGE = "manage"

type ServerOption = { id: string; label: string; item?: SshServerItem }

export function HomePathInput(props: { home: string; onOpen: (directory: string) => void; onBrowse: () => void }) {
  const platform = usePlatform()
  const language = useLanguage()
  const server = useServer()
  const dialog = useDialog()
  const ssh = platform.sshServers
  const sshState = createSshServersState(ssh)
  const activeSsh = () => (server.current?.type === "ssh" ? sshConnectionKey(server.current.host) : undefined)
  const [state, setState] = createStore({
    query: "~/",
    selecting: false,
    connecting: false,
    error: "",
    selected: activeSsh() ?? LOCAL,
  })

  const options = createMemo<ServerOption[]>(() => {
    const local = {
      id: LOCAL,
      label:
        server.current?.type === "http"
          ? server.name || language.t("home.quickAdd.serverLocal")
          : language.t("home.quickAdd.serverLocal"),
    }
    const remote = (sshState()?.servers ?? []).map((item) => ({
      id: item.config.id,
      label: sshServerLabel(item.config),
      item,
    }))
    return [local, ...remote, { id: MANAGE, label: language.t("home.quickAdd.sshManage") }]
  })
  const selected = createMemo(() => options().find((option) => option.id === state.selected) ?? options()[0])
  const remoteTarget = () => selected().item?.config.target

  // Plain async load, not createResource: reading a pending resource (even
  // .latest) suspends the router-level Suspense and flashes the whole home page.
  const [remote, setRemote] = createStore({ target: "", home: "", error: "" })
  createEffect(
    on(remoteTarget, (target) => {
      setRemote({ target: target ?? "", home: "", error: "" })
      if (!target) return
      const started = performance.now()
      ssh!
        .homeDirectory(target)
        .then((home) => {
          if (remote.target !== target) return
          console.debug(`[home-ssh] home target=${target} home=${home} ms=${(performance.now() - started).toFixed(0)}`)
          setRemote("home", home)
        })
        .catch((error) => {
          if (remote.target !== target) return
          const message = error instanceof Error ? error.message : String(error)
          console.warn(`[home-ssh] home failed target=${target} message=${message}`)
          setRemote("error", message)
        })
    }),
  )
  const home = () => (remoteTarget() ? remote.home : props.home)
  const homeError = () => (remoteTarget() ? remote.error : "")
  const targetPath = createMemo(() => (home() ? displayToAbsolute(state.query, home(), home()) : ""))

  createEffect(() => {
    state.query
    setState("error", "")
  })
  createEffect(
    on(
      () => state.selected,
      () => setState({ query: "~/", error: "" }),
      { defer: true },
    ),
  )
  // Follow server switches made elsewhere (server dialog, sidebar).
  createEffect(on(activeSsh, (key) => setState("selected", key ?? LOCAL), { defer: true }))

  const choose = (option: ServerOption | undefined) => {
    if (!option) return
    if (option.id === MANAGE) {
      dialog.show(() => <DialogSettings defaultTab="ssh" />)
      return
    }
    console.debug(`[home-ssh] select server=${option.id}`)
    setState("selected", option.id)
  }

  const waitFor = async (check: () => boolean, label: string, timeoutMs = 10_000) => {
    const started = Date.now()
    while (!check()) {
      if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${label}`)
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }

  /** Make `key` the active connection, then hand the directory to the page. */
  const openOn = async (key: ServerConnection.Key, directory: string) => {
    await waitFor(() => server.list.some((conn) => ServerConnection.key(conn) === key), `connection ${key}`)
    if (server.key !== key) {
      console.debug(`[home-ssh] switch server from=${server.key} to=${key}`)
      server.setActive(key)
      await waitFor(() => server.key === key && server.current !== undefined, `active ${key}`)
    }
    console.debug(`[home-ssh] open server=${key} directory=${directory}`)
    props.onOpen(directory)
  }

  const openRemote = async (item: SshServerItem, directory: string) => {
    if (item.runtime.kind !== "ready") {
      setState("connecting", true)
      console.debug(`[home-ssh] ensure ready id=${item.config.id} runtime=${item.runtime.kind}`)
      try {
        await waitForSshServerReady(ssh!, item.config.id)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        console.warn(`[home-ssh] start failed id=${item.config.id} message=${message}`)
        throw new Error(language.t("home.quickAdd.sshStartFailed", { name: sshServerLabel(item.config), error: message }))
      } finally {
        setState("connecting", false)
      }
    }
    await openOn(ServerConnection.Key.make(sshConnectionKey(item.config.target)), directory)
  }

  async function submit(path = targetPath()) {
    if (!path || state.selecting) return
    setState({ selecting: true, error: "" })
    const item = selected().item
    try {
      if (item) {
        console.debug(`[home-ssh] validate target=${item.config.target} path=${path}`)
        const valid = await platform.validateRemoteDirectory!(item.config.target, path)
        if (!valid) {
          setState("error", language.t("home.quickAdd.invalid"))
          return
        }
        await openRemote(item, valid)
        return
      }
      const valid = platform.filterDirectories ? (await platform.filterDirectories([path]))[0] : path
      if (!valid) {
        setState("error", language.t("home.quickAdd.invalid"))
        return
      }
      if (activeSsh()) {
        await openOn(ServerConnection.Key.make("sidecar"), valid)
        return
      }
      props.onOpen(valid)
    } catch (error) {
      setState("error", error instanceof Error ? error.message : language.t("home.quickAdd.invalid"))
    } finally {
      setState("selecting", false)
    }
  }

  const browse = () => {
    const item = selected().item
    if (!item) {
      props.onBrowse()
      return
    }
    dialog.show(() => (
      <DialogSelectDirectory
        remoteTarget={item.config.target}
        onSelect={(result) => {
          const value = Array.isArray(result) ? result[0] : result
          if (value) void submit(value)
        }}
      />
    ))
  }

  const busyLabel = () => (state.connecting ? language.t("home.quickAdd.connecting") : language.t("common.loading"))

  return (
    <div data-component="home-path-input" class="home-path-launcher relative">
      <div class="home-path-controls flex flex-col gap-2 sm:flex-row">
        {/* Server picker and path field always share one 44px row. */}
        <div data-slot="home-path-field-row" class="flex min-w-0 flex-1 items-center gap-2">
        <Show when={ssh}>
          <Select
            options={options()}
            current={selected()}
            value={(option) => option.id}
            label={(option) => option.label}
            onSelect={choose}
            variant="secondary"
            size="large"
            triggerClass="home-path-server !h-11 max-w-48 shrink-0 !rounded-lg"
            triggerProps={{ "aria-label": language.t("home.quickAdd.server"), "data-slot": "home-path-server" }}
            disabled={state.selecting}
          >
            {(option) => (
              <span class="flex min-w-0 items-center gap-2">
                <Show when={option?.item}>
                  {(item) => (
                    <span
                      aria-hidden="true"
                      class="size-1.5 shrink-0 rounded-full"
                      classList={{
                        "bg-icon-success-base": item().runtime.kind === "ready",
                        "bg-icon-critical-base": item().runtime.kind === "failed",
                        "bg-icon-warning-base": item().runtime.kind === "starting",
                        "bg-border-weak-base": item().runtime.kind === "stopped",
                      }}
                    />
                  )}
                </Show>
                <span class="truncate">{option?.label}</span>
              </span>
            )}
          </Select>
        </Show>
        <DirectoryInput
          label={language.t("home.quickAdd.label")}
          hideLabel
          size="large"
          home={home()}
          remote={remoteTarget()}
          disabled={!!remoteTarget() && !remote.home}
          value={state.query}
          placeholder={language.t("home.quickAdd.placeholder")}
          onChange={(query) => setState("query", query)}
          onSubmit={(path) => void submit(path)}
          onBrowse={browse}
        />
        </div>
        <Button
          size="large"
          variant="primary"
          class="home-path-open !h-11 min-w-24 shrink-0 justify-center"
          disabled={state.selecting || !targetPath()}
          onClick={() => void submit()}
        >
          {state.selecting ? busyLabel() : language.t("home.quickAdd.add")}
        </Button>
      </div>
      <Show when={state.error || homeError()}>
        <div role="alert" class="mt-2 select-text whitespace-pre-wrap break-all text-12-regular text-text-danger">
          {state.error ||
            language.t("home.quickAdd.sshHomeFailed", { name: selected().label, error: homeError() })}
        </div>
      </Show>
    </div>
  )
}
