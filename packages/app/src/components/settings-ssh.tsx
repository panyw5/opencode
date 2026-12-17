import { Component, For, Show, createMemo, onCleanup, onMount } from "solid-js"
import { createStore } from "solid-js/store"
import { Button } from "@opencode-ai/ui/button"
import { Icon } from "@opencode-ai/ui/icon"
import { Select } from "@opencode-ai/ui/select"
import { Switch } from "@opencode-ai/ui/switch"
import { TextField } from "@opencode-ai/ui/text-field"
import { Tooltip } from "@opencode-ai/ui/tooltip"
import { showToast } from "@opencode-ai/ui/toast"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import { createSshServersState } from "@/ssh/state"
import { composeSshTarget, parseSshOptions, splitSshTarget, sshServerLabel, sshTargetFieldsError } from "@/ssh/target"
import type { SshAuthPrompt, SshConnectionTest, SshManagedKey, SshServerInput, SshServerItem } from "@/ssh/types"

type FormState = {
  /** "new" or the id of the server being edited */
  mode: string
  name: string
  host: string
  user: string
  port: string
  identityFile: string
  identityKeyId: string
  sshOptions: string
  autoStart: boolean
  injectAuth: boolean
}

const emptyForm = (): FormState => ({
  mode: "new",
  name: "",
  host: "",
  user: "",
  port: "",
  identityFile: "",
  identityKeyId: "",
  sshOptions: "",
  autoStart: true,
  injectAuth: true,
})

export const SettingsSsh: Component = () => {
  const language = useLanguage()
  const platform = usePlatform()
  const api = platform.sshServers!
  const state = createSshServersState(api)
  const [store, setStore] = createStore({
    form: undefined as FormState | undefined,
    test: undefined as (SshConnectionTest & { signature: string }) | undefined,
    testing: false,
    saving: false,
    busy: {} as Record<string, string | undefined>,
    error: "",
    keys: [] as SshManagedKey[],
    keyLabel: "",
    auth: undefined as SshAuthPrompt | undefined,
    working: false,
    notice: "",
  })

  const servers = createMemo(() => state()?.servers ?? [])
  const formTarget = createMemo(() => (store.form ? composeSshTarget(store.form) : ""))
  const sshOptions = createMemo(() => parseSshOptions(store.form?.sshOptions ?? ""))
  const formError = createMemo(() => {
    if (!store.form) return null
    return sshTargetFieldsError(store.form) ?? (sshOptions().invalid !== null ? ("settings.ssh.error.options" as const) : null)
  })
  // Any connection-affecting edit invalidates a previous successful test.
  const signature = createMemo(
    () => `${formTarget()}\n${store.form?.identityKeyId || store.form?.identityFile.trim() || ""}\n${sshOptions().options.join(" ")}`,
  )
  // Existing configurations must remain editable while the host is unreachable.
  const saveNeedsTest = createMemo(
    () => store.form?.mode === "new" && !(store.test?.reachable === true && store.test.signature === signature()),
  )
  const canSave = createMemo(() => !!store.form && !formError() && !saveNeedsTest() && !store.saving)

  const input = (): SshServerInput => {
    const form = store.form!
    return {
      target: formTarget(),
      name: form.name.trim() || undefined,
      identityFile: form.identityKeyId ? undefined : form.identityFile.trim() || undefined,
      identityKeyId: form.identityKeyId || undefined,
      sshOptions: sshOptions().options,
      autoStart: form.autoStart,
      injectAuth: form.injectAuth,
    }
  }

  const fail = (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    console.warn(`[settings-ssh] action failed message=${message}`)
    setStore("error", message)
  }

  const zh = () => language.t("common.cancel") === "取消"
  const text = (en: string, cn: string) => zh() ? cn : en
  const identityOptions = createMemo(() => {
    const selected = store.form?.identityKeyId
    return [
      { id: "", label: text("SSH agent or private key file", "SSH agent 或私钥文件") },
      ...(selected && !store.keys.some((key) => key.id === selected)
        ? [{ id: selected, label: text("Missing managed key", "托管密钥缺失") }]
        : []),
      ...store.keys.map(({ id, label }) => ({ id, label })),
    ]
  })
  const refreshKeys = async () => setStore("keys", await api.listKeys())
  const work = async (action: () => Promise<void>) => {
    if (store.working) return
    setStore({ working: true, error: "", notice: "" })
    try { await action() } catch (error) { fail(error) } finally { setStore({ working: false, auth: undefined }) }
  }
  const answer = (value: string | boolean | null) => {
    const prompt = store.auth
    if (!prompt) return
    setStore("auth", undefined)
    void api.answerAuthPrompt(prompt.id, value).catch(fail)
  }
  onMount(() => {
    void refreshKeys().catch(fail)
    const off = api.onAuthPrompt((prompt) => setStore("auth", prompt))
    onCleanup(() => { off(); if (store.auth) void api.answerAuthPrompt(store.auth.id, null).catch(() => undefined) })
  })

  const openForm = (item?: SshServerItem) => {
    setStore({ test: undefined, error: "" })
    if (!item) {
      setStore("form", emptyForm())
      return
    }
    setStore("form", {
      mode: item.config.id,
      name: item.config.name ?? "",
      ...splitSshTarget(item.config.target),
      identityFile: item.config.identityFile ?? "",
      identityKeyId: item.config.identityKeyId ?? "",
      sshOptions: (item.config.sshOptions ?? []).join(" "),
      autoStart: item.config.autoStart,
      injectAuth: item.config.injectAuth !== false,
    })
  }

  const patch = (next: Partial<FormState>) => setStore("form", (form) => (form ? { ...form, ...next } : form))

  const test = async () => {
    if (!store.form || formError() || store.testing) return
    const current = signature()
    setStore({ testing: true, error: "" })
    console.debug(`[settings-ssh] test start target=${formTarget()}`)
    try {
      const result = await api.testConnection(input())
      console.debug(
        `[settings-ssh] test done target=${result.target} reachable=${result.reachable} opencode=${result.opencode?.version ?? "none"} ms=${result.durationMs}`,
      )
      setStore("test", { ...result, signature: current })
    } catch (error) {
      fail(error)
    } finally {
      setStore("testing", false)
    }
  }

  const save = async () => {
    const form = store.form
    if (!form || !canSave()) return
    setStore({ saving: true, error: "" })
    console.debug(`[settings-ssh] save mode=${form.mode} target=${formTarget()}`)
    try {
      if (form.mode === "new") await api.addServer(input())
      else await api.updateServer(form.mode, input())
      console.debug(`[settings-ssh] save done mode=${form.mode} target=${formTarget()}`)
      setStore({ form: undefined, test: undefined })
      showToast({ title: language.t("settings.ssh.saved") })
    } catch (error) {
      fail(error)
    } finally {
      setStore("saving", false)
    }
  }

  const act = async (
    item: SshServerItem,
    action: "start" | "stop" | "remove" | "stopRemote" | "restartRemote",
  ) => {
    const id = item.config.id
    if (store.busy[id]) return
    const name = sshServerLabel(item.config)
    if (action === "remove" && !window.confirm(language.t("settings.ssh.removeConfirm", { name }))) return
    if (action === "stopRemote" && !window.confirm(language.t("settings.ssh.remote.stopConfirm", { name }))) return
    if (action === "restartRemote" && !window.confirm(language.t("settings.ssh.remote.restartConfirm", { name }))) return
    setStore("busy", id, action)
    setStore("error", "")
    console.debug(`[settings-ssh] ${action} id=${id}`)
    try {
      if (action === "start") await api.startServer(id)
      if (action === "stop") await api.stopServer(id)
      if (action === "remove") await api.removeServer(id)
      if (action === "stopRemote") await api.stopRemote(id)
      if (action === "restartRemote") await api.restartRemote(id)
    } catch (error) {
      fail(error)
    } finally {
      setStore("busy", id, undefined)
    }
  }

  const statusLabel = (item: SshServerItem) =>
    item.runtime.kind === "starting" && item.runtime.detail
      ? language.t(`settings.ssh.progress.${item.runtime.detail}`)
      : language.t(`dialog.server.ssh.status.${item.runtime.kind}`)
  const remoteInfo = (item: SshServerItem) => (item.runtime.kind === "ready" ? item.runtime.remote : undefined)
  const opencodeCheck = (target: string) => state()?.opencodeChecks[target]

  return (
    <div data-component="settings-ssh" class="flex flex-col gap-6 px-6 py-5">
      <header class="flex flex-wrap items-start justify-between gap-3">
        <div class="flex min-w-0 flex-col gap-1">
          <h2 class="text-18-semibold">{language.t("settings.ssh.title")}</h2>
          <p class="text-14-regular text-text-weak">{language.t("settings.ssh.description")}</p>
        </div>
        <Show when={!store.form}>
          <Button size="small" variant="primary" data-action="ssh-add" onClick={() => openForm()}>
            <Icon name="plus" size="small" />
            {language.t("settings.ssh.add")}
          </Button>
        </Show>
      </header>

      <section class="flex flex-col gap-2" data-component="ssh-managed-keys">
        <h3 class="text-14-medium">{text("Managed SSH keys", "托管 SSH 密钥")}</h3>
        <p class="text-12-regular text-text-weak">{text("On macOS and Linux. Generated private keys have no passphrase and stay in private local storage. Deleting a local key does not revoke it on the server.", "适用于 macOS 和 Linux。生成的私钥不设口令，仅保存在本机私有目录。删除本地密钥不会撤销远端授权。")}</p>
        <div class="flex items-end gap-2">
          <TextField label={text("Key label", "密钥名称")} value={store.keyLabel} onChange={(keyLabel) => setStore("keyLabel", keyLabel)} />
          <Button data-action="ssh-key-generate" disabled={store.working || !store.keyLabel.trim()} onClick={() => void work(async () => {
            await api.generateKey(store.keyLabel.trim())
            setStore("keyLabel", "")
            await refreshKeys()
          })}>{text("Generate Ed25519 key", "生成 Ed25519 密钥")}</Button>
        </div>
        <For each={store.keys}>{(key) => <div class="flex flex-wrap items-center gap-2 text-13-regular">
          <span>{key.label}</span><code class="select-text break-all">{key.fingerprint}</code>
          <Button size="small" onClick={() => void navigator.clipboard.writeText(key.publicKey).catch(fail)}>{text("Copy public key", "复制公钥")}</Button>
          <Button size="small" disabled={store.working || servers().some((item) => item.config.identityKeyId === key.id)} onClick={() => {
            if (!window.confirm(text(`Delete local key ${key.label}?`, `删除本地密钥 ${key.label}？`))) return
            void work(async () => { await api.removeKey(key.id); if (store.form?.identityKeyId === key.id) patch({ identityKeyId: "" }); await refreshKeys() })
          }}>{text("Delete", "删除")}</Button>
        </div>}</For>
      </section>

      <Show when={store.notice}><p role="status">{store.notice}</p></Show>
      <Show when={store.auth} keyed>{(prompt) => <form class="flex flex-col items-start gap-2 rounded-lg border border-border-base p-4" data-component="ssh-auth-prompt" onSubmit={(event) => {
        event.preventDefault()
        const field = event.currentTarget.querySelector("input")
        const value = field?.value
        if (field) field.value = ""
        answer(prompt.kind === "host" ? true : value ?? null)
      }}>
        <p>{prompt.target}</p>
        <Show when={prompt.kind === "host"} fallback={<label>{text("Remote account password (not saved)", "远端账户密码（不保存）")} <input class="rounded border border-border-base bg-surface-base px-2 py-1" type="password" autocomplete="off" required maxLength={4096} ref={(el) => queueMicrotask(() => el.focus())} /></label>}>
          <p>{text("Verify this host fingerprint independently before trusting it:", "请通过独立渠道核对主机指纹，再确认信任：")} <code class="select-text break-all">{prompt.fingerprint}</code></p>
        </Show>
        <div class="flex gap-2"><Button type="button" onClick={() => answer(null)}>{language.t("common.cancel")}</Button><Button type="submit" variant="primary">{prompt.kind === "host" ? text("Trust host", "信任主机") : text("Authenticate", "认证")}</Button></div>
      </form>}</Show>

      <Show when={store.error}>
        <p role="alert" class="select-text whitespace-pre-wrap break-all text-13-regular text-icon-critical-base">
          {store.error}
        </p>
      </Show>

      <Show when={store.form}>
        {(form) => (
          <section
            data-component="ssh-server-form"
            class="flex flex-col gap-4 rounded-lg border border-border-base bg-surface-base p-4"
          >
            <h3 class="text-14-medium">
              {form().mode === "new" ? language.t("settings.ssh.add") : language.t("settings.ssh.edit")}
            </h3>
            <TextField
              label={language.t("settings.ssh.field.name")}
              placeholder={language.t("settings.ssh.field.namePlaceholder")}
              value={form().name}
              onChange={(name) => patch({ name })}
              data-field="name"
            />
            <div class="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,6rem)]">
              <TextField
                label={language.t("settings.ssh.field.host")}
                placeholder={language.t("settings.ssh.field.hostPlaceholder")}
                value={form().host}
                validationState={formError() === "settings.ssh.error.host" && form().host ? "invalid" : "valid"}
                onChange={(host) => patch({ host })}
                data-field="host"
              />
              <TextField
                label={language.t("settings.ssh.field.user")}
                placeholder={language.t("settings.ssh.field.userPlaceholder")}
                value={form().user}
                validationState={formError() === "settings.ssh.error.user" ? "invalid" : "valid"}
                onChange={(user) => patch({ user })}
                data-field="user"
              />
              <TextField
                label={language.t("settings.ssh.field.port")}
                placeholder="22"
                inputMode="numeric"
                value={form().port}
                validationState={formError() === "settings.ssh.error.port" ? "invalid" : "valid"}
                onChange={(port) => patch({ port })}
                data-field="port"
              />
            </div>
            <Show when={store.keys.length || form().identityKeyId}>
              <div class="flex min-w-0 flex-col gap-2">
                <span data-slot="input-label">{text("SSH identity", "SSH 身份密钥")}</span>
                <Select
                  options={identityOptions()}
                  current={identityOptions().find((option) => option.id === form().identityKeyId)}
                  value={(option) => (option.id ? `key:${option.id}` : "default")}
                  label={(option) => option.label}
                  onSelect={(option) => option && patch({ identityKeyId: option.id })}
                  variant="secondary"
                  size="large"
                  triggerStyle={{ width: "100%", "justify-content": "space-between" }}
                  triggerProps={{ "aria-label": text("SSH identity", "SSH 身份密钥"), "data-field": "identityKeyId" }}
                />
              </div>
            </Show>
            <Show when={!form().identityKeyId}><TextField
              label={language.t("settings.ssh.field.identityFile")}
              placeholder="~/.ssh/id_ed25519"
              description={language.t("settings.ssh.field.identityFileHint")}
              value={form().identityFile}
              onChange={(identityFile) => patch({ identityFile })}
              data-field="identityFile"
            /></Show>
            <TextField
              label={language.t("settings.ssh.field.sshOptions")}
              placeholder="IPQoS=none ProxyJump=bastion"
              description={
                sshOptions().invalid !== null
                  ? undefined
                  : language.t("settings.ssh.field.sshOptionsHint")
              }
              error={
                sshOptions().invalid !== null
                  ? language.t("settings.ssh.error.options", { option: sshOptions().invalid! })
                  : undefined
              }
              validationState={sshOptions().invalid !== null ? "invalid" : "valid"}
              value={form().sshOptions}
              onChange={(value) => patch({ sshOptions: value })}
              data-field="sshOptions"
            />
            <div class="flex flex-col gap-3">
              <Switch checked={form().autoStart} onChange={(autoStart) => patch({ autoStart })}>
                {language.t("settings.ssh.field.autoStart")}
              </Switch>
              <div class="flex items-center gap-1.5">
                <Switch checked={form().injectAuth} onChange={(injectAuth) => patch({ injectAuth })}>
                  {language.t("settings.ssh.field.injectAuth")}
                </Switch>
                <Tooltip value={language.t("settings.ssh.field.injectAuthHint")} placement="top">
                  <span
                    data-slot="ssh-inject-auth-help"
                    class="flex text-text-weak"
                    aria-label={language.t("settings.ssh.field.injectAuthHint")}
                  >
                    <Icon name="help" size="small" />
                  </span>
                </Tooltip>
              </div>
            </div>
            <p class="text-12-regular text-text-weak">
              <Show when={formTarget()} fallback={language.t("settings.ssh.hint")}>
                {(target) => (
                  <>
                    {language.t("settings.ssh.target")}: <code class="font-mono text-text-base">{target()}</code>
                  </>
                )}
              </Show>
            </p>

            <Show when={store.test && store.test.signature === signature() ? store.test : undefined}>
              {(result) => (
                <div
                  data-component="ssh-test-result"
                  data-reachable={result().reachable ? "true" : "false"}
                  class="flex flex-col gap-1 rounded-md border border-border-weak-base p-3 text-13-regular"
                >
                  <div class="flex items-center gap-2 text-14-medium">
                    <Icon name={result().reachable ? "circle-check" : "circle-x"} />
                    {result().reachable
                      ? language.t("settings.ssh.test.ok", { ms: result().durationMs })
                      : language.t("settings.ssh.test.failed")}
                  </div>
                  <Show when={result().error}>
                    <span class="select-text whitespace-pre-wrap break-all text-icon-critical-base">{result().error}</span>
                  </Show>
                  <Show when={result().home}>
                    <span class="text-text-weak">
                      {language.t("settings.ssh.test.home")}: <code class="font-mono">{result().home}</code>
                    </span>
                  </Show>
                  <Show when={result().reachable}>
                    <span
                      classList={{
                        "text-text-weak": !!result().opencode?.version,
                        "text-icon-warning-base": !result().opencode?.version,
                      }}
                    >
                      {result().opencode?.version
                        ? language.t("settings.ssh.test.opencode", {
                            version: result().opencode!.version!,
                            path: result().opencode!.resolvedPath ?? "",
                          })
                        : language.t("settings.ssh.test.noOpencode")}
                    </span>
                  </Show>
                </div>
              )}
            </Show>

            <div class="flex flex-wrap justify-end gap-2">
              <Show when={form().mode === "new"}><Button size="small" data-action="ssh-connect-once" disabled={!!formError() || store.working || store.saving} onClick={() => void work(async () => {
                await api.connectOnce(input())
                setStore({ form: undefined, test: undefined, notice: text("Temporary SSH connection is ready", "临时 SSH 连接已就绪") })
              })}>{text("Connect once with password", "使用密码连接一次")}</Button></Show>
              <Show when={form().identityKeyId}><Button size="small" data-action="ssh-install-key" disabled={!!formError() || store.working || store.saving} onClick={() => void work(async () => {
                const result = await api.installKey(input(), form().identityKeyId)
                setStore("notice", result.verified ? text("Public key verified. You can now test and save the SSH configuration.", "公钥已验证。现在可以测试并保存 SSH 配置。") : text("Public key is installed, but key-only login could not be verified.", "公钥已安装，但未能验证仅用密钥登录。"))
              })}>{text("Install public key with password", "使用密码安装公钥")}</Button></Show>
              <Button size="small" variant="ghost" onClick={() => setStore({ form: undefined, test: undefined })}>
                {language.t("common.cancel")}
              </Button>
              <Button
                size="small"
                variant="secondary"
                data-action="ssh-test"
                disabled={!!formError() || store.testing}
                onClick={() => void test()}
              >
                {store.testing ? language.t("settings.ssh.testing") : language.t("settings.ssh.test")}
              </Button>
              <Button
                size="small"
                variant="primary"
                data-action="ssh-save"
                disabled={!canSave()}
                title={!formError() && saveNeedsTest() ? language.t("settings.ssh.saveNeedsTest") : undefined}
                onClick={() => void save()}
              >
                {language.t("common.save")}
              </Button>
            </div>
          </section>
        )}
      </Show>

      <section class="flex flex-col gap-3">
        <Show
          when={servers().length > 0}
          fallback={<p class="text-13-regular text-text-weak">{language.t("dialog.server.ssh.empty")}</p>}
        >
          <div class="divide-y divide-border-base rounded-lg border border-border-base bg-surface-base">
            <For each={servers()}>
              {(item) => {
                const check = () => opencodeCheck(item.config.target)
                const busy = () => store.busy[item.config.id]
                return (
                  <div
                    data-slot="ssh-server"
                    data-server-id={item.config.id}
                    data-runtime={item.runtime.kind}
                    class="flex flex-wrap items-center justify-between gap-3 p-3"
                  >
                    <div class="flex min-w-0 flex-1 items-start gap-3">
                      <span
                        aria-hidden="true"
                        class="mt-1.5 size-2 shrink-0 rounded-full"
                        classList={{
                          "bg-icon-success-base": item.runtime.kind === "ready",
                          "bg-icon-critical-base": item.runtime.kind === "failed",
                          "bg-icon-warning-base": item.runtime.kind === "starting",
                          "bg-border-weak-base": item.runtime.kind === "stopped",
                        }}
                      />
                      <div class="flex min-w-0 flex-col gap-0.5">
                        <div class="flex flex-wrap items-center gap-2">
                          <span class="truncate text-14-medium text-text-strong">{sshServerLabel(item.config)}</span>
                          <span class="rounded-full border border-border-base px-2 py-0.5 text-11-regular">
                            {statusLabel(item)}
                          </span>
                        </div>
                        <code class="truncate text-12-regular text-text-weak">
                          {item.config.target}
                          {item.config.identityFile ? ` · ${item.config.identityFile}` : ""}
                          {item.config.sshOptions?.length
                            ? ` · ${item.config.sshOptions.map((option) => `-o ${option}`).join(" ")}`
                            : ""}
                        </code>
                        <Show when={check()}>
                          {(value) => (
                            <span
                              class="text-12-regular"
                              classList={{
                                "text-text-weak": !value().error,
                                "text-icon-warning-base": !!value().error,
                              }}
                            >
                              {value().version ? `opencode ${value().version}` : language.t("settings.ssh.test.noOpencode")}
                            </span>
                          )}
                        </Show>
                        <Show when={remoteInfo(item)}>
                          {(remote) => (
                            <span data-slot="ssh-remote-info" class="text-12-regular text-text-weak">
                              {language.t(remote().started ? "settings.ssh.remote.started" : "settings.ssh.remote.reattached", {
                                version: remote().version,
                                pid: remote().pid,
                              })}
                            </span>
                          )}
                        </Show>
                        <Show when={remoteInfo(item)?.secretsStale}>
                          <span data-slot="ssh-remote-stale" class="text-12-regular text-icon-warning-base">
                            {language.t("settings.ssh.remote.stale")}
                          </span>
                        </Show>
                        <Show when={item.runtime.kind === "failed" ? item.runtime.message : undefined}>
                          {(message) => (
                            <span class="select-text whitespace-pre-wrap break-all text-12-regular text-icon-critical-base">
                              {message()}
                            </span>
                          )}
                        </Show>
                      </div>
                    </div>
                    <div class="flex shrink-0 flex-wrap items-center gap-1.5">
                      <Show
                        when={item.runtime.kind === "ready" || item.runtime.kind === "starting"}
                        fallback={
                          <Button
                            size="small"
                            variant="secondary"
                            disabled={!!busy()}
                            onClick={() => void act(item, "start")}
                          >
                            {language.t("settings.ssh.connect")}
                          </Button>
                        }
                      >
                        <Button
                          size="small"
                          variant="secondary"
                          disabled={!!busy()}
                          onClick={() => void act(item, "stop")}
                        >
                          {language.t("settings.ssh.disconnect")}
                        </Button>
                      </Show>
                      <Show when={item.runtime.kind === "ready"}>
                        <Button
                          size="small"
                          variant={remoteInfo(item)?.secretsStale ? "primary" : "ghost"}
                          data-action="ssh-restart-remote"
                          disabled={!!busy()}
                          onClick={() => void act(item, "restartRemote")}
                        >
                          {language.t("settings.ssh.remote.restart")}
                        </Button>
                        <Button
                          size="small"
                          variant="ghost"
                          data-action="ssh-stop-remote"
                          disabled={!!busy()}
                          onClick={() => void act(item, "stopRemote")}
                        >
                          {language.t("settings.ssh.remote.stop")}
                        </Button>
                      </Show>
                      <Button size="small" variant="ghost" disabled={!!busy()} onClick={() => openForm(item)}>
                        {language.t("settings.ssh.edit")}
                      </Button>
                      <Button
                        size="small"
                        variant="ghost"
                        disabled={!!busy()}
                        onClick={() => void act(item, "remove")}
                      >
                        {language.t("dialog.server.ssh.remove")}
                      </Button>
                    </div>
                  </div>
                )
              }}
            </For>
          </div>
        </Show>
      </section>
    </div>
  )
}
