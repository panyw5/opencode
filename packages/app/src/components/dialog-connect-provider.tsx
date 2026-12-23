import type { ProviderAuthAuthorization, ProviderAuthMethod } from "@opencode-ai/sdk/v2/client"
import { Button } from "@opencode-ai/ui/button"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { Dialog } from "@opencode-ai/ui/dialog"
import { Icon, type IconProps } from "@opencode-ai/ui/icon"
import { IconButton } from "@opencode-ai/ui/icon-button"
import { List, type ListRef } from "@opencode-ai/ui/list"
import { ProviderIcon } from "@opencode-ai/ui/provider-icon"
import { Spinner } from "@opencode-ai/ui/spinner"
import { TextField } from "@opencode-ai/ui/text-field"
import { showToast } from "@opencode-ai/ui/toast"
import { createEffect, createMemo, createResource, Match, onCleanup, onMount, Show, Switch } from "solid-js"
import { createStore, produce } from "solid-js/store"
import { Link } from "@/components/link"
import { useGlobalSDK } from "@/context/global-sdk"
import { useGlobalSync } from "@/context/global-sync"
import { useLanguage } from "@/context/language"
import { DialogSelectProvider } from "./dialog-select-provider"

export function DialogConnectProvider(props: { provider: string }) {
  const dialog = useDialog()
  const globalSync = useGlobalSync()
  const globalSDK = useGlobalSDK()
  const language = useLanguage()

  const alive = { value: true }
  const timer = { current: undefined as ReturnType<typeof setTimeout> | undefined }

  onCleanup(() => {
    alive.value = false
    if (timer.current === undefined) return
    clearTimeout(timer.current)
    timer.current = undefined
  })

  const provider = createMemo(() => {
    const match = globalSync.data.provider.all?.find((x) => x.id === props.provider)
    if (match) return match
    return {
      id: props.provider,
      name: props.provider === "commandcode" ? "Command Code" : props.provider,
      source: "custom" as const,
      env: [],
      options: {},
      models: {},
    }
  })
  const fallback = createMemo<ProviderAuthMethod[]>(() => [
    {
      type: "api" as const,
      label: language.t("provider.connect.method.apiKey"),
    },
  ])
  const [auth] = createResource(
    () => props.provider,
    async () => {
      const cached = globalSync.data.provider_auth[props.provider]
      if (cached) return cached
      const res = await globalSDK.client.provider.auth()
      if (!alive.value) return fallback()
      globalSync.set("provider_auth", res.data ?? {})
      return res.data?.[props.provider] ?? fallback()
    },
    // Resolved from the start so `auth.latest` never suspends the dialog's
    // Suspense boundary; the local `loading()` spinner covers the fetch.
    { initialValue: undefined as ProviderAuthMethod[] | undefined },
  )
  const loading = createMemo(() => auth.loading && !globalSync.data.provider_auth[props.provider])
  const methods = createMemo(() => auth.latest ?? globalSync.data.provider_auth[props.provider] ?? fallback())
  const [store, setStore] = createStore({
    methodIndex: undefined as undefined | number,
    authorization: undefined as undefined | ProviderAuthAuthorization,
    promptInputs: undefined as undefined | Record<string, string>,
    state: "pending" as undefined | "pending" | "complete" | "error" | "prompt",
    error: undefined as string | undefined,
  })

  type Action =
    | { type: "method.select"; index: number }
    | { type: "method.reset" }
    | { type: "auth.prompt" }
    | { type: "auth.inputs"; inputs: Record<string, string> }
    | { type: "auth.pending" }
    | { type: "auth.complete"; authorization: ProviderAuthAuthorization }
    | { type: "auth.error"; error: string }

  function dispatch(action: Action) {
    setStore(
      produce((draft) => {
        if (action.type === "method.select") {
          draft.methodIndex = action.index
          draft.authorization = undefined
          draft.promptInputs = undefined
          draft.state = undefined
          draft.error = undefined
          return
        }
        if (action.type === "method.reset") {
          draft.methodIndex = undefined
          draft.authorization = undefined
          draft.promptInputs = undefined
          draft.state = undefined
          draft.error = undefined
          return
        }
        if (action.type === "auth.prompt") {
          draft.state = "prompt"
          draft.error = undefined
          return
        }
        if (action.type === "auth.inputs") {
          draft.promptInputs = action.inputs
          draft.state = undefined
          draft.error = undefined
          return
        }
        if (action.type === "auth.pending") {
          draft.state = "pending"
          draft.error = undefined
          return
        }
        if (action.type === "auth.complete") {
          draft.state = "complete"
          draft.authorization = action.authorization
          draft.error = undefined
          return
        }
        draft.state = "error"
        draft.error = action.error
      }),
    )
  }

  const method = createMemo(() => (store.methodIndex !== undefined ? methods().at(store.methodIndex!) : undefined))

  const methodLabel = (value?: { type?: string; label?: string }) => {
    if (!value) return ""
    if (value.type === "api") return language.t("provider.connect.method.apiKey")
    return value.label ?? ""
  }

  const methodIcon = (value?: { type?: string; label?: string }): IconProps["name"] => {
    if (!value || value.type === "api") return "shield"
    if (value.label?.toLowerCase().includes("headless")) return "terminal"
    return "globe"
  }

  function formatError(value: unknown, fallback: string): string {
    if (value && typeof value === "object" && "data" in value) {
      const data = (value as { data?: { message?: unknown } }).data
      if (typeof data?.message === "string" && data.message) return data.message
    }
    if (value && typeof value === "object" && "error" in value) {
      const nested = formatError((value as { error?: unknown }).error, "")
      if (nested) return nested
    }
    if (value && typeof value === "object" && "message" in value) {
      const message = (value as { message?: unknown }).message
      if (typeof message === "string" && message) return message
    }
    if (value instanceof Error && value.message) return value.message
    if (typeof value === "string" && value) return value
    return fallback
  }

  async function selectMethod(index: number, inputs?: Record<string, string>) {
    if (timer.current !== undefined) {
      clearTimeout(timer.current)
      timer.current = undefined
    }

    const method = methods()[index]
    dispatch({ type: "method.select", index })

    if (method.type === "api" && method.prompts?.length) {
      if (!inputs) {
        dispatch({ type: "auth.prompt" })
        return
      }
      dispatch({ type: "auth.inputs", inputs })
      return
    }

    if (method.type === "oauth") {
      if (method.prompts?.length && !inputs) {
        dispatch({ type: "auth.prompt" })
        return
      }
      dispatch({ type: "auth.pending" })
      const start = Date.now()
      await globalSDK.client.provider.oauth
        .authorize(
          {
            providerID: props.provider,
            method: index,
            inputs,
          },
          { throwOnError: true },
        )
        .then((x) => {
          if (!alive.value) return
          const elapsed = Date.now() - start
          const delay = 1000 - elapsed

          if (delay > 0) {
            if (timer.current !== undefined) clearTimeout(timer.current)
            timer.current = setTimeout(() => {
              timer.current = undefined
              if (!alive.value) return
              dispatch({ type: "auth.complete", authorization: x.data! })
            }, delay)
            return
          }
          dispatch({ type: "auth.complete", authorization: x.data! })
        })
        .catch((e) => {
          if (!alive.value) return
          dispatch({ type: "auth.error", error: formatError(e, language.t("common.requestFailed")) })
        })
    }
  }

  function AuthPromptsView() {
    const [formStore, setFormStore] = createStore({
      value: {} as Record<string, string>,
      index: 0,
    })

    const prompts = createMemo<NonNullable<ProviderAuthMethod["prompts"]>>(() => {
      const value = method()
      return value?.prompts ?? []
    })
    const matches = (prompt: NonNullable<ReturnType<typeof prompts>[number]>, value: Record<string, string>) => {
      if (!prompt.when) return true
      const actual = value[prompt.when.key]
      if (actual === undefined) return false
      return prompt.when.op === "eq" ? actual === prompt.when.value : actual !== prompt.when.value
    }
    const current = createMemo(() => {
      const all = prompts()
      const index = all.findIndex((prompt, index) => index >= formStore.index && matches(prompt, formStore.value))
      if (index === -1) return
      return {
        index,
        prompt: all[index],
      }
    })
    const valid = createMemo(() => {
      const item = current()
      if (!item || item.prompt.type !== "text") return false
      const value = formStore.value[item.prompt.key] ?? ""
      return value.trim().length > 0
    })

    async function next(index: number, value: Record<string, string>) {
      if (store.methodIndex === undefined) return
      const next = prompts().findIndex((prompt, i) => i > index && matches(prompt, value))
      if (next !== -1) {
        setFormStore("index", next)
        return
      }
      if (method()?.type === "api") {
        dispatch({ type: "auth.inputs", inputs: value })
        return
      }
      await selectMethod(store.methodIndex, value)
    }

    async function handleSubmit(e: SubmitEvent) {
      e.preventDefault()
      const item = current()
      if (!item || item.prompt.type !== "text") return
      if (!valid()) return
      await next(item.index, formStore.value)
    }

    const item = () => current()
    const text = createMemo(() => {
      const prompt = item()?.prompt
      if (!prompt || prompt.type !== "text") return
      return prompt
    })
    const select = createMemo(() => {
      const prompt = item()?.prompt
      if (!prompt || prompt.type !== "select") return
      return prompt
    })

    return (
      <form onSubmit={handleSubmit} class="flex flex-col gap-4">
        <Switch>
          <Match when={item()?.prompt.type === "text"}>
            <TextField
              autofocus
              type="text"
              label={text()?.message ?? ""}
              placeholder={text()?.placeholder}
              value={text() ? (formStore.value[text()!.key] ?? "") : ""}
              onChange={(value) => {
                const prompt = text()
                if (!prompt) return
                setFormStore("value", prompt.key, value)
              }}
            />
            <div class="flex items-center justify-end gap-2 pt-1">
              <Button type="button" size="normal" variant="ghost" onClick={() => dialog.close()}>
                {language.t("common.cancel")}
              </Button>
              <Button type="submit" size="normal" variant="primary" disabled={!valid()}>
                {language.t("common.continue")}
              </Button>
            </div>
          </Match>
          <Match when={item()?.prompt.type === "select"}>
            <div class="w-full flex flex-col gap-2.5">
              <div class="text-12-regular text-text-weak">{select()?.message}</div>
              <div class="rounded-lg border border-border-weak-base/80 bg-surface-base/35 p-1">
                <List
                  style={{ padding: 0 }}
                  activeIcon="chevron-right"
                  items={select()?.options ?? []}
                  key={(x) => x.value}
                  current={select()?.options.find((x) => x.value === formStore.value[select()!.key])}
                  onSelect={(value) => {
                    if (!value) return
                    const prompt = select()
                    if (!prompt) return
                    const nextValue = {
                      ...formStore.value,
                      [prompt.key]: value.value,
                    }
                    setFormStore("value", prompt.key, value.value)
                    void next(item()!.index, nextValue)
                  }}
                >
                  {(option) => (
                    <div class="w-full flex items-center justify-between gap-3 py-1.5 px-1 min-w-0">
                      <span class="text-14-medium text-text-strong truncate">{option.label}</span>
                      <Show when={option.hint}>
                        <span class="text-12-regular text-text-weak truncate">{option.hint}</span>
                      </Show>
                    </div>
                  )}
                </List>
              </div>
            </div>
          </Match>
        </Switch>
      </form>
    )
  }

  let listRef: ListRef | undefined
  function handleKey(e: KeyboardEvent) {
    if (e.key === "Enter" && e.target instanceof HTMLInputElement) {
      return
    }
    if (e.key === "Escape") return
    listRef?.onKeyDown(e)
  }

  let auto = false
  createEffect(() => {
    if (auto) return
    if (loading()) return
    if (methods().length === 1) {
      auto = true
      selectMethod(0)
    }
  })

  function markProviderConnected(id: string) {
    const prev = globalSync.data.provider
    if (!prev || !Array.isArray(prev.connected) || !Array.isArray(prev.all)) return
    const connected = prev.connected.includes(id) ? prev.connected : [...prev.connected, id]
    if (connected === prev.connected) return
    globalSync.set("provider", { ...prev, connected })
  }

  async function loadConnectedProviderList() {
    const directory = globalSync.data.path.directory
    console.log(`[connect] list providers provider=${props.provider} directory=${directory || "(none)"}`)
    const client = directory ? globalSDK.createClient({ directory }) : globalSDK.client
    const result = await Promise.race([
      client.provider.list(),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error("provider list timeout")), 8000)
      }),
    ])
    return result.data
  }

  async function complete() {
    console.log(`[connect] complete start provider=${props.provider}`)
    markProviderConnected(props.provider)
    dialog.close()
    showToast({
      variant: "success",
      icon: "circle-check",
      title: language.t("provider.connect.toast.connected.title", { provider: provider().name }),
      description: language.t("provider.connect.toast.connected.description", { provider: provider().name }),
    })
    try {
      const listed = await loadConnectedProviderList()
      if (listed) {
        const connected = listed.connected.includes(props.provider)
          ? listed.connected
          : [...listed.connected, props.provider]
        const match = listed.all.find((item) => item.id === props.provider)
        console.log(
          `[connect] listed provider=${props.provider} all=${String(listed.all.length)} connected=${String(connected.includes(props.provider))} models=${String(match ? Object.keys(match.models).length : 0)}`,
        )
        globalSync.set("provider", { ...listed, connected })
      }
      await globalSync.provider.refresh()
      console.log(`[connect] refresh done provider=${props.provider}`)
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err)
      console.log(`[connect] refresh failed provider=${props.provider} error=${message}`)
    }
  }

  function goBack() {
    if (methods().length === 1) {
      dialog.show(() => <DialogSelectProvider />)
      return
    }
    if (store.authorization) {
      dispatch({ type: "method.reset" })
      return
    }
    if (store.methodIndex !== undefined) {
      dispatch({ type: "method.reset" })
      return
    }
    dialog.show(() => <DialogSelectProvider />)
  }

  function MethodSelection() {
    return (
      <div class="flex flex-col gap-3">
        <div class="text-12-regular text-text-weak">
          {language.t("provider.connect.selectMethod", { provider: provider().name })}
        </div>
        <div class="rounded-lg border border-border-weak-base/80 bg-surface-base/35 p-1">
          <List
            ref={(ref) => {
              listRef = ref
            }}
            style={{ padding: 0 }}
            activeIcon="chevron-right"
            items={methods}
            key={(m) => m?.label}
            onSelect={async (selected, index) => {
              if (!selected) return
              selectMethod(index)
            }}
          >
            {(i) => (
              <div class="w-full flex items-center gap-3 py-1.5 px-1 min-w-0">
                <div class="size-7 rounded-md bg-surface-raised-base/60 border border-border-weak-base/60 flex items-center justify-center shrink-0">
                  <Icon name={methodIcon(i)} size="small" class="text-icon-base" />
                </div>
                <span class="text-14-medium text-text-strong truncate">{methodLabel(i)}</span>
              </div>
            )}
          </List>
        </div>
      </div>
    )
  }

  function ApiAuthView() {
    const [formStore, setFormStore] = createStore({
      value: "",
      error: undefined as string | undefined,
      submitting: false,
    })

    async function handleSubmit(e: SubmitEvent) {
      e.preventDefault()
      if (formStore.submitting) return

      const form = e.currentTarget as HTMLFormElement
      const formData = new FormData(form)
      const apiKey = String(formData.get("apiKey") ?? formStore.value ?? "").trim()

      if (!apiKey) {
        setFormStore("error", language.t("provider.connect.apiKey.required"))
        return
      }

      setFormStore("error", undefined)
      setFormStore("submitting", true)
      console.log(`[connect] submit provider=${props.provider} keyLen=${String(apiKey.length)}`)
      try {
        await globalSDK.client.auth.set({
          providerID: props.provider,
          auth: {
            type: "api",
            key: apiKey,
            ...(store.promptInputs ? { metadata: store.promptInputs } : {}),
          },
        })
        console.log(`[connect] auth.set ok provider=${props.provider}`)
        await complete()
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err)
        console.log(`[connect] submit failed provider=${props.provider} error=${message}`)
        if (!alive.value) return
        setFormStore("error", message)
        showToast({ title: language.t("common.requestFailed"), description: message })
      } finally {
        if (alive.value) setFormStore("submitting", false)
      }
    }

    return (
      <div class="flex flex-col gap-4">
        <Switch>
          <Match when={provider().id === "opencode"}>
            <div class="flex flex-col gap-1.5 text-12-regular text-text-weak leading-relaxed">
              <div>{language.t("provider.connect.opencodeZen.line1")}</div>
              <div>{language.t("provider.connect.opencodeZen.line2")}</div>
              <div>
                {language.t("provider.connect.opencodeZen.visit.prefix")}
                <Link href="https://opencode.ai/zen" tabIndex={-1}>
                  {language.t("provider.connect.opencodeZen.visit.link")}
                </Link>
                {language.t("provider.connect.opencodeZen.visit.suffix")}
              </div>
            </div>
          </Match>
          <Match when={true}>
            <div class="text-12-regular text-text-weak leading-relaxed">
              {language.t("provider.connect.apiKey.description", { provider: provider().name })}
            </div>
          </Match>
        </Switch>
        <form onSubmit={handleSubmit} class="flex flex-col gap-4">
          <TextField
            autofocus
            type="text"
            label={language.t("provider.connect.apiKey.label", { provider: provider().name })}
            placeholder={language.t("provider.connect.apiKey.placeholder")}
            name="apiKey"
            value={formStore.value}
            onChange={(v) => setFormStore("value", v)}
            validationState={formStore.error ? "invalid" : undefined}
            error={formStore.error}
            disabled={formStore.submitting}
          />
          <div class="flex items-center justify-end gap-2 pt-1">
            <Button
              type="button"
              size="normal"
              variant="ghost"
              onClick={() => dialog.close()}
              disabled={formStore.submitting}
            >
              {language.t("common.cancel")}
            </Button>
            <Button type="submit" size="normal" variant="primary" disabled={formStore.submitting}>
              {formStore.submitting ? language.t("provider.connect.status.inProgress") : language.t("common.continue")}
            </Button>
          </div>
        </form>
      </div>
    )
  }

  function OAuthCodeView() {
    const [formStore, setFormStore] = createStore({
      value: "",
      error: undefined as string | undefined,
    })

    async function handleSubmit(e: SubmitEvent) {
      e.preventDefault()

      const form = e.currentTarget as HTMLFormElement
      const formData = new FormData(form)
      const code = formData.get("code") as string

      if (!code?.trim()) {
        setFormStore("error", language.t("provider.connect.oauth.code.required"))
        return
      }

      setFormStore("error", undefined)
      const result = await globalSDK.client.provider.oauth
        .callback({
          providerID: props.provider,
          method: store.methodIndex,
          code,
        })
        .then((value) => (value.error ? { ok: false as const, error: value.error } : { ok: true as const }))
        .catch((error) => ({ ok: false as const, error }))
      if (result.ok) {
        await complete()
        return
      }
      setFormStore("error", formatError(result.error, language.t("provider.connect.oauth.code.invalid")))
    }

    return (
      <div class="flex flex-col gap-4">
        <div class="text-12-regular text-text-weak leading-relaxed">
          {language.t("provider.connect.oauth.code.visit.prefix")}
          <Link href={store.authorization!.url}>{language.t("provider.connect.oauth.code.visit.link")}</Link>
          {language.t("provider.connect.oauth.code.visit.suffix", { provider: provider().name })}
        </div>
        <form onSubmit={handleSubmit} class="flex flex-col gap-4">
          <TextField
            autofocus
            type="text"
            label={language.t("provider.connect.oauth.code.label", { method: method()?.label ?? "" })}
            placeholder={language.t("provider.connect.oauth.code.placeholder")}
            name="code"
            value={formStore.value}
            onChange={(v) => setFormStore("value", v)}
            validationState={formStore.error ? "invalid" : undefined}
            error={formStore.error}
          />
          <div class="flex items-center justify-end gap-2 pt-1">
            <Button type="button" size="normal" variant="ghost" onClick={() => dialog.close()}>
              {language.t("common.cancel")}
            </Button>
            <Button type="submit" size="normal" variant="primary">
              {language.t("common.continue")}
            </Button>
          </div>
        </form>
      </div>
    )
  }

  function OAuthAutoView() {
    const code = createMemo(() => {
      const instructions = store.authorization?.instructions
      if (instructions?.includes(":")) {
        return instructions.split(":")[1]?.trim()
      }
      return instructions
    })

    onMount(() => {
      void (async () => {
        const result = await globalSDK.client.provider.oauth
          .callback({
            providerID: props.provider,
            method: store.methodIndex,
          })
          .then((value) => (value.error ? { ok: false as const, error: value.error } : { ok: true as const }))
          .catch((error) => ({ ok: false as const, error }))

        if (!alive.value) return

        if (!result.ok) {
          const message = formatError(result.error, language.t("common.requestFailed"))
          dispatch({ type: "auth.error", error: message })
          return
        }

        await complete()
      })()
    })

    return (
      <div class="flex flex-col gap-4">
        <div class="text-12-regular text-text-weak leading-relaxed">
          {language.t("provider.connect.oauth.auto.visit.prefix")}
          <Link href={store.authorization!.url}>{language.t("provider.connect.oauth.auto.visit.link")}</Link>
          {language.t("provider.connect.oauth.auto.visit.suffix", { provider: provider().name })}
        </div>
        <TextField
          label={language.t("provider.connect.oauth.auto.confirmationCode")}
          class="font-mono"
          value={code()}
          readOnly
          copyable
        />
        <div class="flex items-center gap-2.5 rounded-lg border border-border-weak-base/70 bg-surface-base/40 px-3 py-2.5 text-12-regular text-text-weak">
          <Spinner class="size-4 shrink-0" />
          <span>{language.t("provider.connect.status.waiting")}</span>
        </div>
      </div>
    )
  }

  return (
    <Dialog
      fit
      transition
      containerStyle={{ width: "min(calc(100vw - 32px), 460px)" }}
      title={
        <div class="flex items-center gap-2.5 min-w-0">
          <IconButton
            tabIndex={-1}
            icon="arrow-left"
            variant="ghost"
            onClick={goBack}
            aria-label={language.t("common.goBack")}
            class="-ml-1.5 shrink-0"
          />
          <ProviderIcon id={props.provider} class="size-4.5 shrink-0 icon-strong-base" />
          <span class="truncate">
            <Switch>
              <Match when={props.provider === "anthropic" && method()?.label?.toLowerCase().includes("max")}>
                {language.t("provider.connect.title.anthropicProMax")}
              </Match>
              <Match when={true}>{language.t("provider.connect.title", { provider: provider().name })}</Match>
            </Switch>
          </span>
        </div>
      }
    >
      <div class="px-[18px] pb-5 pt-0.5">
        <div
          class="outline-none"
          onKeyDown={handleKey}
          tabIndex={0}
          autofocus={store.methodIndex === undefined ? true : undefined}
        >
          <Switch>
            <Match when={loading()}>
              <div class="flex items-center justify-center gap-2.5 py-6 text-12-regular text-text-weak">
                <Spinner class="size-4 shrink-0" />
                <span>{language.t("provider.connect.status.inProgress")}</span>
              </div>
            </Match>
            <Match when={store.methodIndex === undefined}>
              <MethodSelection />
            </Match>
            <Match when={store.state === "pending"}>
              <div class="flex items-center justify-center gap-2.5 py-6 text-12-regular text-text-weak">
                <Spinner class="size-4 shrink-0" />
                <span>{language.t("provider.connect.status.inProgress")}</span>
              </div>
            </Match>
            <Match when={store.state === "prompt"}>
              <AuthPromptsView />
            </Match>
            <Match when={store.state === "error"}>
              <div class="flex items-start gap-2.5 rounded-lg border border-border-critical-base/40 bg-surface-critical-base/10 px-3.5 py-3 text-12-regular text-text-critical-base">
                <Icon name="circle-ban-sign" size="small" class="text-icon-critical-base shrink-0 mt-0.5" />
                <span class="break-words">{language.t("provider.connect.status.failed", { error: store.error ?? "" })}</span>
              </div>
            </Match>
            <Match when={method()?.type === "api"}>
              <ApiAuthView />
            </Match>
            <Match when={method()?.type === "oauth"}>
              <Switch>
                <Match when={store.authorization?.method === "code"}>
                  <OAuthCodeView />
                </Match>
                <Match when={store.authorization?.method === "auto"}>
                  <OAuthAutoView />
                </Match>
              </Switch>
            </Match>
          </Switch>
        </div>
      </div>
    </Dialog>
  )
}
