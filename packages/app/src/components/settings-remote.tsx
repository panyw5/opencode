import { Component, For, Show, createMemo, createSignal, onCleanup, onMount } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import QRCode from "qrcode"
import { Button } from "@opencode-ai/ui/button"
import { Icon } from "@opencode-ai/ui/icon"
import { Select } from "@opencode-ai/ui/select"
import { showToast } from "@opencode-ai/ui/toast"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import type { RemoteAccessStatus, RemoteDevice, RemotePairing } from "@/remote/types"
import {
  createPairingOperationController,
  connectionPending,
  connectionElapsed,
  deviceActivityAt,
  pairingRemainingSeconds,
  readRemoteAccessSnapshot,
  revokeAfterConfirmation,
  shouldClearPairing,
  sortRemoteDevices,
  writeRemoteAccessSnapshot,
} from "@/remote/access-ui"

export const SettingsRemote: Component = () => {
  const language = useLanguage()
  const platform = usePlatform()
  const api = platform.remoteAccess!
  const cached = readRemoteAccessSnapshot(api)
  console.debug(
    `[settings-remote] mount cacheHit=${Boolean(cached?.status)} cachedPhase=${cached?.status?.phase ?? "none"} cachedDevices=${cached?.devices?.length ?? -1}`,
  )
  const sortOptions = createMemo(() => [
    { value: "activity", label: language.t("settings.remote.sort.activity") },
    { value: "paired", label: language.t("settings.remote.sort.paired") },
  ])
  const [store, setStore] = createStore({
    status: cached?.status as RemoteAccessStatus | undefined,
    devices: (cached?.devices ?? []) as RemoteDevice[],
    devicesLoaded: cached?.devices !== undefined,
    pairing: undefined as (RemotePairing & { qr: string }) | undefined,
    busy: false,
    pairingBusy: false,
    disabling: false,
    error: "",
    deviceSort: "activity" as "activity" | "paired",
    now: Date.now(),
  })
  const devices = createMemo(() => sortRemoteDevices(store.devices, store.deviceSort))
  const [remaining, setRemaining] = createSignal(0)
  let generation = 0
  let eventGeneration = 0
  let actionGeneration = 0
  const pairingOperation = createPairingOperationController()
  let lastUrl: string | undefined = cached?.status?.url
  let disposed = false
  let timer: ReturnType<typeof setInterval> | undefined
  let expiryTimer: ReturnType<typeof setTimeout> | undefined

  const applyStatus = (status: RemoteAccessStatus) => {
    if (store.status) setStore("status", reconcile(status))
    else setStore("status", status)
  }

  const invalidatePairing = () => {
    pairingOperation.invalidate()
    setStore({ pairing: undefined, pairingBusy: false })
    if (expiryTimer) clearTimeout(expiryTimer)
    expiryTimer = undefined
  }

  const refresh = async () => {
    const current = ++generation
    const currentEvent = eventGeneration
    try {
      const [status, devices] = await Promise.all([api.status(), api.devices()])
      if (disposed || current !== generation || currentEvent !== eventGeneration) return
      writeRemoteAccessSnapshot(api, { status, devices })
      if (shouldClearPairing({ status, previousUrl: lastUrl, devices, previousDevices: store.devices })) {
        invalidatePairing()
      }
      lastUrl = status.url
      setStore("devices", reconcile(devices, { key: "id" }))
      setStore("devicesLoaded", true)
      applyStatus(status)
      setStore("error", "")
      console.debug(`[settings-remote] refreshed phase=${status.phase} enabled=${status.enabled} devices=${devices.length}`)
    } catch (error) {
      if (disposed || current !== generation || currentEvent !== eventGeneration) return
      setStore("error", error instanceof Error ? error.message : String(error))
      console.warn(`[settings-remote] refresh failed message=${error instanceof Error ? error.message : String(error)}`)
    }
  }

  onMount(() => {
    const unsubscribe = api.onStatus((status) => {
      if (disposed) return
      eventGeneration++
      writeRemoteAccessSnapshot(api, { status })
      if (
        shouldClearPairing({ status, previousUrl: lastUrl, devices: store.devices, previousDevices: store.devices })
      ) {
        invalidatePairing()
      }
      lastUrl = status.url
      applyStatus(status)
      void refresh()
    })
    void refresh()
    let ticks = 0
    timer = setInterval(() => {
      setStore("now", Date.now())
      if (++ticks % 5 === 0 && !store.busy) void refresh()
      const expiresAt = store.pairing?.expiresAt
      if (!expiresAt) return
      const value = pairingRemainingSeconds(expiresAt)
      setRemaining(value)
      if (value === 0) setStore("pairing", undefined)
    }, 1000)
    onCleanup(() => {
      disposed = true
      generation++
      unsubscribe()
      if (timer) clearInterval(timer)
      if (expiryTimer) clearTimeout(expiryTimer)
    })
  })

  const act = async (operation: () => Promise<RemoteAccessStatus | void>, allowBusy = false) => {
    if (store.busy && !allowBusy) return
    const current = ++actionGeneration
    setStore({ busy: true, error: "" })
    try {
      const status = await operation()
      if (disposed || current !== actionGeneration) return
      if (status) {
        writeRemoteAccessSnapshot(api, { status })
        applyStatus(status)
      }
      await refresh()
    } catch (error) {
      if (!disposed && current === actionGeneration) {
        setStore("error", error instanceof Error ? error.message : String(error))
      }
    } finally {
      if (!disposed && current === actionGeneration) setStore("busy", false)
    }
  }

  const enable = () => {
    if (!window.confirm(language.t("settings.remote.enableConfirm"))) return
    void act(() => api.enable())
  }

  const retry = () => {
    if (!store.status?.enabled) {
      void refresh()
      return
    }
    void act(() => api.enable())
  }

  const disable = async () => {
    if (store.disabling) return
    invalidatePairing()
    setStore("disabling", true)
    await act(() => api.disable(), true)
    if (!disposed) setStore("disabling", false)
  }

  const pair = async () => {
    if (store.busy || store.pairingBusy) return
    invalidatePairing()
    const current = pairingOperation.start()
    if (current === undefined) return
    setStore({ error: "", pairingBusy: true })
    try {
      const pairing = await api.pair()
      const qr = await QRCode.toDataURL(pairing.url, { margin: 1, width: 224, errorCorrectionLevel: "M" })
      if (disposed || !pairingOperation.isCurrent(current) || store.status?.phase !== "online") return
      setStore("pairing", { ...pairing, qr })
      setRemaining(pairingRemainingSeconds(pairing.expiresAt))
      if (expiryTimer) clearTimeout(expiryTimer)
      expiryTimer = setTimeout(
        () => {
          if (!pairingOperation.isCurrent(current)) return
          invalidatePairing()
          setRemaining(0)
        },
        Math.max(0, pairing.expiresAt - Date.now()),
      )
    } catch (error) {
      if (!disposed && pairingOperation.isCurrent(current)) {
        setStore("error", error instanceof Error ? error.message : String(error))
      }
    } finally {
      if (!disposed && pairingOperation.finish(current)) setStore("pairingBusy", false)
    }
  }

  const copy = async () => {
    if (!store.pairing) return
    try {
      await navigator.clipboard.writeText(store.pairing.url)
      showToast({ title: language.t("settings.remote.copied") })
    } catch (error) {
      setStore("error", error instanceof Error ? error.message : String(error))
    }
  }

  const revoke = (device: RemoteDevice) => {
    void revokeAfterConfirmation(
      device.id,
      () => window.confirm(language.t("settings.remote.revokeConfirm", { name: device.name })),
      (id) => act(async () => api.revoke(id)),
    )
  }

  const reset = () => {
    if (!window.confirm(language.t("settings.remote.resetConfirm"))) return
    invalidatePairing()
    void act(() => api.reset())
  }

  const date = (value: number) =>
    new Date(value).toLocaleString(language.locale(), {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    })
  const connectionState = (device: RemoteDevice) =>
    store.status?.phase === "online" ? (device.connection?.state ?? "unknown") : "offline"

  return (
    <div data-component="settings-remote" class="flex flex-col gap-6 px-6 py-5">
      <header class="flex flex-col gap-1">
        <h2 class="text-18-semibold">{language.t("settings.remote.title")}</h2>
        <p class="text-14-regular text-text-weak">{language.t("settings.remote.description")}</p>
      </header>
      <div
        data-slot="remote-status-card"
        class="rounded-lg border border-border-base bg-surface-base p-4 flex flex-col gap-3"
      >
        <Show
          when={store.status}
          fallback={
            <>
              <div data-slot="remote-status-loading" class="flex items-center gap-2 text-14-medium text-text-weak">
                <Icon name="settings-gear" />
                {language.t("common.loading")}
                {language.t("common.loading.ellipsis")}
              </div>
              <Show when={store.error}>
                <p role="alert" class="text-13-regular text-icon-critical-base">
                  {store.error}
                </p>
                <Button size="small" disabled={store.busy} onClick={retry}>
                  {language.t("settings.remote.retry")}
                </Button>
              </Show>
            </>
          }
        >
          {(status) => (
            <>
              <div class="flex items-center gap-2 text-14-medium">
                <Icon name={status().phase === "online" ? "circle-check" : "settings-gear"} />
                {status().phase === "connecting" && status().stage
                  ? language.t(`settings.remote.stage.${status().stage}`)
                  : language.t(`settings.remote.phase.${status().phase}`)}
              </div>
              <Show when={connectionPending(status())}>
                <div
                  data-component="remote-connection-progress"
                  class="flex flex-col gap-2 text-13-regular text-text-weak"
                >
                  <Show
                    when={connectionElapsed(status(), store.now)}
                    fallback={<p>{language.t("settings.remote.elapsedUnavailable")}</p>}
                  >
                    {(elapsed) => (
                      <p data-slot="remote-connection-elapsed" class="tabular-nums">
                        {language.t("settings.remote.elapsed", { duration: elapsed() })}
                      </p>
                    )}
                  </Show>
                  <Show when={connectionElapsed(status(), store.now, true)}>
                    {(elapsed) => (
                      <p data-slot="remote-connection-stage-elapsed" class="tabular-nums">
                        {language.t("settings.remote.stageElapsed", { duration: elapsed() })}
                      </p>
                    )}
                  </Show>
                  <Show when={status().stage === "registering" || status().stage === "waiting-certificate"}>
                    <p>{language.t("settings.remote.initialSetupHint")}</p>
                  </Show>
                  <p>{language.t("settings.remote.backgroundHint")}</p>
                </div>
              </Show>
              <Show when={status().error || store.error}>
                <p role="alert" class="text-13-regular text-icon-critical-base">
                  {store.error || status().error}
                </p>
              </Show>
              <Show when={status().phase === "error" || store.error}>
                <Button size="small" disabled={store.busy} onClick={retry}>
                  {language.t("settings.remote.retry")}
                </Button>
              </Show>
              <Show when={!status().enabled && !store.busy}>
                <p class="text-13-regular text-text-weak">{language.t("settings.remote.enableDescription")}</p>
                <Button size="small" variant="primary" disabled={store.busy} onClick={enable}>
                  {language.t("settings.remote.enable")}
                </Button>
              </Show>
              <Show when={status().enabled || store.busy}>
                <Show when={status().url}>
                  {(url) => (
                    <span data-slot="remote-public-address" class="select-text text-13-regular text-text-base break-all">
                      {url()}
                    </span>
                  )}
                </Show>
                <div class="flex flex-wrap gap-2">
                  <Button
                    size="small"
                    disabled={store.busy || store.pairingBusy || status().phase !== "online"}
                    onClick={() => void pair()}
                  >
                    {language.t("settings.remote.pair")}
                  </Button>
                  <Button size="small" variant="ghost" disabled={store.disabling} onClick={() => void disable()}>
                    {language.t("settings.remote.disable")}
                  </Button>
                </div>
              </Show>
            </>
          )}
        </Show>
      </div>
      <Show when={store.pairing && remaining() > 0}>
        {(pairing) => (
          <div class="rounded-lg border border-border-base bg-surface-base p-4 flex flex-col items-start gap-3">
            <h3 class="text-14-medium">{language.t("settings.remote.pairTitle")}</h3>
            <div class="flex flex-wrap items-center gap-3">
              <img
                class="size-56 rounded bg-white p-2"
                src={store.pairing?.qr}
                alt={language.t("settings.remote.qrAlt")}
              />
              <Button size="large" class="size-56! shrink-0 flex-col gap-3!" onClick={() => void copy()}>
                <Icon name="copy" size="large" />
                {language.t("settings.remote.copyLink")}
              </Button>
            </div>
            <p class="text-13-regular text-text-weak">
              {language.t("settings.remote.pairExpires", { seconds: remaining() })}
            </p>
          </div>
        )}
      </Show>
      <section class="flex flex-col gap-3">
        <div class="flex flex-wrap items-center justify-between gap-3">
          <h3 class="text-14-medium">{language.t("settings.remote.devices")}</h3>
          <Select
            class="ml-auto"
            triggerProps={{ "aria-label": language.t("settings.remote.sort"), "data-slot": "remote-device-sort" }}
            options={sortOptions()}
            current={sortOptions().find((o) => o.value === store.deviceSort)}
            value={(o) => o.value}
            label={(o) => o.label}
            onSelect={(o) => o && setStore("deviceSort", o.value === "paired" ? "paired" : "activity")}
            variant="secondary"
            size="small"
            triggerVariant="settings"
          />
          <Button size="small" variant="ghost" disabled={store.busy || !store.status} onClick={reset}>
            {language.t("settings.remote.reset")}
          </Button>
        </div>
        <p class="text-12-regular text-text-weak">{language.t("settings.remote.presenceHint")}</p>
        <Show
          when={store.devices.length > 0}
          fallback={
            <Show when={store.devicesLoaded}>
              <p class="text-13-regular text-text-weak">{language.t("settings.remote.devicesEmpty")}</p>
            </Show>
          }
        >
          <div class="rounded-lg border border-border-base bg-surface-base divide-y divide-border-base">
            <For each={devices()}>
              {(device) => (
                <div
                  data-slot="remote-device"
                  data-device-id={device.id}
                  class="flex items-center justify-between gap-3 p-3"
                >
                  <div class="min-w-0 flex flex-col gap-1">
                    <div class="flex flex-wrap items-center gap-2">
                      <span class="text-14-medium truncate">{device.name}</span>
                      <span
                        data-slot="remote-device-state"
                        data-state={connectionState(device)}
                        class="rounded-full border border-border-base px-2 py-0.5 text-11-regular"
                        classList={{ "text-text-success-base": connectionState(device) === "active" }}
                      >
                        {language.t(`settings.remote.connection.${connectionState(device)}`)}
                      </span>
                      <code class="text-11-regular text-text-weak">#{device.id.slice(0, 8)}</code>
                    </div>
                    <span data-slot="remote-device-paired" class="text-12-regular text-text-weak">
                      {language.t("settings.remote.devicePaired", { date: date(device.createdAt) })}
                    </span>
                    <span data-slot="remote-device-seen" class="text-12-regular text-text-weak">
                      {language.t("settings.remote.deviceSeen", { date: date(deviceActivityAt(device)) })}
                    </span>
                    <Show when={store.status?.phase === "online"}>
                      <For each={device.connection?.pages ?? []}>
                        {(page) => (
                          <span data-slot="remote-device-page" class="break-all text-12-regular text-text-base">
                            {language.t("settings.remote.currentPage")}：
                            {language.t(`settings.remote.page.${page.kind}`)}
                            {page.project ? ` · ${page.project}` : ""}
                            {page.sessionID ? ` · #${page.sessionID.slice(-8)}` : ""}
                            {!page.visible ? ` · ${language.t("settings.remote.connection.background")}` : ""}
                          </span>
                        )}
                      </For>
                    </Show>
                  </div>
                  <Button size="small" variant="ghost" disabled={store.busy} onClick={() => revoke(device)}>
                    {language.t("settings.remote.revoke")}
                  </Button>
                </div>
              )}
            </For>
          </div>
        </Show>
      </section>
    </div>
  )
}
