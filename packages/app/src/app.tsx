import "@/index.css"
import { I18nProvider } from "@opencode-ai/ui/context"
import { DialogProvider } from "@opencode-ai/ui/context/dialog"
import { FileComponentProvider } from "@opencode-ai/ui/context/file"
import { MarkedProvider } from "@opencode-ai/ui/context/marked"
import { File } from "@opencode-ai/ui/file"
import { Font } from "@opencode-ai/ui/font"
import { IconPackProvider } from "@opencode-ai/ui/icon"
import { Splash } from "@opencode-ai/ui/logo"
import { ThemeProvider } from "@opencode-ai/ui/theme/context"
import { MetaProvider } from "@solidjs/meta"
import { type BaseRouterProps, Route, Router, useParams } from "@solidjs/router"
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query"
import { type Duration, Effect } from "effect"
import {
  type Accessor,
  type Component,
  createMemo,
  createEffect,
  createResource,
  createSignal,
  ErrorBoundary,
  For,
  type JSX,
  lazy,
  onCleanup,
  onMount,
  type ParentProps,
  Show,
  Suspense,
} from "solid-js"
import { createStore } from "solid-js/store"
import { Dynamic } from "solid-js/web"
import { CommandProvider } from "@/context/command"
import { CommentsProvider } from "@/context/comments"
import { FileProvider } from "@/context/file"
import { GlobalSDKProvider } from "@/context/global-sdk"
import { SessionGraphProvider } from "@/context/session-graph"
import { GlobalSyncProvider } from "@/context/global-sync"
import { QuickQAProvider } from "@/context/quick-qa"
import { OpenAppsProvider } from "@/context/open-apps"
import { ExtensionHostProvider } from "@/extensions/host"
import { notifyExtensionPageError } from "@/extensions/safe-mode"
import { LanguageProvider, type Locale, useLanguage } from "@/context/language"
import { LayoutProvider, useLayout } from "@/context/layout"
import { ModelsProvider } from "@/context/models"
import { NotificationProvider } from "@/context/notification"
import { PermissionProvider } from "@/context/permission"
import { usePlatform } from "@/context/platform"
import { PromptProvider } from "@/context/prompt"
import { SessionImagePromptProvider } from "@/components/prompt-input/image-preview"
import { ServerConnection, ServerProvider, serverName, useServer } from "@/context/server"
import { SessionHistoryProvider } from "@/context/session-history"
import { SettingsProvider, useSettings } from "@/context/settings"
import { SDKProvider } from "@/context/sdk"
import { SyncProvider } from "@/context/sync"
import { useGlobalSync } from "@/context/global-sync"
import { TerminalProvider } from "@/context/terminal"
import { ConfigShellPending } from "@/pages/config-shell"
import { LazyConfigPage, prefetchConfigPageWhenIdle } from "@/utils/prefetch-config"
import DirectoryLayout from "@/pages/directory-layout"
import Layout from "@/pages/layout"
import { ErrorPage } from "./pages/error"
import { useCheckServerHealth } from "./utils/server-health"
import { decode64 } from "@/utils/base64"
import { sameWorkspacePath } from "@/pages/layout/helpers"
import { pickSessionTabsTarget, useSessionTabs } from "@/context/session-tabs"
import { TitlebarActionsPlaceholder } from "@/components/titlebar-actions-placeholder"

const HomeRoute = lazy(() => import("@/pages/home"))
const Session = lazy(() => import("@/pages/session"))
const Scheduled = lazy(() => import("@/pages/scheduled"))
const ProjectTasks = lazy(() => import("@/pages/project-tasks"))
const Loading = () => <div class="size-full" />

// Config is not needed for the session shell. In the Windows Electron
// renderer, Vite's dev-module graph made this prefetch compete with the first
// workspace/session requests for several seconds, so wait until the app has
// become interactive and the first paint has settled before starting it.
if (typeof window !== "undefined") {
  const windowsElectron = navigator.userAgent.includes("Windows") && navigator.userAgent.includes("Electron")
  if (windowsElectron) {
    console.info("[config-perf] startup prefetch deferred platform=windows-electron")
    window.addEventListener(
      "opencode:startup-interactive",
      () => {
        console.info("[config-perf] startup interactive; scheduling deferred prefetch delayMs=5000")
        window.setTimeout(() => {
          prefetchConfigPageWhenIdle()
        }, 5000)
      },
      { once: true },
    )
  } else {
    // Keep the existing behavior for web and non-Windows desktop builds.
    prefetchConfigPageWhenIdle()
  }
}

function configPerfSinceClick() {
  const clickAt = (window as Window & { __configNavClickAt?: number }).__configNavClickAt
  if (typeof clickAt !== "number") return "n/a"
  return `${(performance.now() - clickAt).toFixed(1)}ms`
}

function ConfigRouteFrame(props: ParentProps) {
  const platform = usePlatform()
  const layout = useLayout()

  createEffect(() => {
    console.info(
      `[config-perf] route-frame effect pathname=${window.location.pathname} sinceClick=${configPerfSinceClick()}`,
    )
  })

  onMount(() => {
    console.info(`[config-perf] route-frame mount sinceClick=${configPerfSinceClick()}`)
    if (platform.platform !== "desktop") return
    queueMicrotask(() => {
      if (!layout.sidebar.opened()) return
      layout.sidebar.close()
    })
  })

  return (
    <>
      <TitlebarActionsPlaceholder surface="config" />
      {props.children}
    </>
  )
}

const SessionRoute = () => {
  const params = useParams()
  const layout = useLayout()
  const allowed = () => {
    if (params.id) return true
    const directory = decode64(params.dir ?? "") ?? ""
    const drafts = layout.sessionBar.drafts()
    const match = drafts.some((draft) => draft.id === params.draftID && sameWorkspacePath(draft.directory, directory))
    if (!match) {
      const draft = drafts.find((item) => item.id === params.draftID)
      console.debug(
        `[session-route] draft rejected id=${params.draftID ?? "none"} routeDir=${directory || "none"} draftDir=${draft?.directory ?? "none"} count=${drafts.length}`,
      )
    }
    return match
  }
  // While a submitted draft promotes into a session, the router transition
  // keeps params.id stale for a while. Keep rendering the draft page (composer
  // text intact, send button spinning) instead of blanking the content area;
  // submit.ts defers clearing the draft scope until the route commits.
  return (
    <SessionProviders>
      <Show when={allowed()} fallback={<div class="size-full bg-background-stronger" />}>
        <Session />
      </Show>
    </SessionProviders>
  )
}

const ProjectIndexRoute = () => {
  const params = useParams()
  const layout = useLayout()
  const sessionTabs = useSessionTabs()
  let generation = 0

  createEffect(() => {
    if (!layout.ready()) return
    const run = ++generation
    const directory = decode64(params.dir ?? "") ?? ""
    const target = pickSessionTabsTarget({
      tabs: layout.sessionBar.all(),
      drafts: layout.sessionBar.drafts(),
      directory,
      fallback: "home",
    })
    // A project opened with no live session tabs or drafts (e.g. dropping a
    // new folder into the app) should land on a fresh session for that
    // project instead of the home page. Closing every tab still goes home
    // via planSessionTabClose, which never passes through this route.
    let resolved = target
    if (target.type === "home" && directory) {
      const draft = sessionTabs.createDraft(directory, "project-index")
      resolved = { type: "draft", ...draft }
    }
    console.debug(
      `[project-index] fallback start run=${run} directory=${directory || "none"} target=${resolved.type} tabs=${layout.sessionBar.all().length} drafts=${layout.sessionBar.drafts().length}`,
    )
    void sessionTabs.activate(resolved, { replace: true }).then((result) => {
      console.debug(`[project-index] fallback complete run=${run} target=${resolved.type} result=${result}`)
      if (result !== "failed" || resolved.type === "home" || run !== generation) return
      console.warn(`[project-index] fallback failed target=${resolved.type}; navigating home`)
      return sessionTabs.activate({ type: "home" }, { replace: true })
    })
  })
  onCleanup(() => generation++)

  return null
}

const ConfigRoute = () => (
  <ConfigRouteFrame>
    <ErrorBoundary
      fallback={(error, reset) => {
        // Page-level boundary: count the crash toward extension crash-strike
        // safe mode when an extension failure was observed this launch.
        notifyExtensionPageError()
        // 捕获 context 相关错误，提供重试机制
        if (error.message?.includes("GlobalSyncProvider")) {
          return (
            <div class="flex size-full items-center justify-center">
              <div class="flex flex-col items-center gap-4">
                <div class="text-sm text-muted-foreground">配置页面加载失败</div>
                <button
                  class="rounded-md bg-primary px-4 py-2 text-sm text-primary-foreground hover:bg-primary/90"
                  onClick={() => reset()}
                >
                  重试
                </button>
              </div>
            </div>
          )
        }
        return <ErrorPage error={error} />
      }}
    >
      <Suspense fallback={<ConfigShellPending source="suspense" />}>
        <LazyConfigPage />
      </Suspense>
    </ErrorBoundary>
  </ConfigRouteFrame>
)

function GlobalConfigRoute() {
  const globalSync = useGlobalSync()
  const directory = createMemo(() => globalSync.data.path.directory || globalSync.data.path.home)

  createEffect(() => {
    console.info(
      `[config-perf] global-config-route directory=${directory() || "none"} ready=${String(globalSync.data.ready)} providerAll=${String(globalSync.data.provider.all.length)} sinceClick=${configPerfSinceClick()}`,
    )
  })

  return (
    <Show when={directory()} keyed fallback={<ConfigShellPending source="directory" />}>
      {(directory) => (
        <SDKProvider directory={() => directory}>
          <SyncProvider>
            <ConfigRoute />
          </SyncProvider>
        </SDKProvider>
      )}
    </Show>
  )
}

function CrashProbe() {
  const [armed, setArmed] = createSignal(false)

  onMount(() => {
    if (!import.meta.env.DEV) return
    if (!new URLSearchParams(location.search).has("force_error")) return
    requestAnimationFrame(() => setArmed(true))
  })

  if (armed()) throw new Error("Forced error page")
  return null
}

function UiI18nBridge(props: ParentProps) {
  const language = useLanguage()
  return <I18nProvider value={{ locale: language.intl, t: language.t }}>{props.children}</I18nProvider>
}

declare global {
  interface Window {
    __OPENCODE__?: {
      updaterEnabled?: boolean
      serverPassword?: string
      deepLinks?: string[]
      initialPath?: string | null
      wsl?: boolean
    }
    api?: {
      setTitlebar?: (theme: { mode: "light" | "dark" }) => Promise<void>
      browser?: import("@/pages/session/browser-panel").WindowBrowserApi
    }
  }
}

function MarkedProviderWithNativeParser(props: ParentProps) {
  const platform = usePlatform()
  return (
    <MarkedProvider
      nativeParser={platform.platform === "desktop" ? platform.parseMarkdown : undefined}
      mathOutput={platform.platform === "desktop" ? "html" : "htmlAndMathml"}
    >
      {props.children}
    </MarkedProvider>
  )
}

function QueryProvider(props: ParentProps) {
  const client = new QueryClient()
  return <QueryClientProvider client={client}>{props.children}</QueryClientProvider>
}

function IconPackFromSettings(props: ParentProps) {
  const settings = useSettings()
  return <IconPackProvider pack={settings.appearance.iconPack()}>{props.children}</IconPackProvider>
}

function AppShellProviders(props: ParentProps) {
  return (
    <SettingsProvider>
      <QuickQAProvider>
        <IconPackFromSettings>
          <PermissionProvider>
            <SessionHistoryProvider>
              <LayoutProvider>
                <NotificationProvider>
                  <ModelsProvider>
                    <CommandProvider>
                      <ExtensionHostProvider>
                        <Layout>{props.children}</Layout>
                      </ExtensionHostProvider>
                    </CommandProvider>
                  </ModelsProvider>
                </NotificationProvider>
              </LayoutProvider>
            </SessionHistoryProvider>
          </PermissionProvider>
        </IconPackFromSettings>
      </QuickQAProvider>
    </SettingsProvider>
  )
}

function SessionProviders(props: ParentProps) {
  return (
    <TerminalProvider>
      <FileProvider>
        <CommentsProvider>{props.children}</CommentsProvider>
      </FileProvider>
    </TerminalProvider>
  )
}

function RouterRoot(props: ParentProps<{ appChildren?: JSX.Element }>) {
  return (
    <PromptProvider>
      <SessionImagePromptProvider>
        <AppShellProviders>
          <Suspense fallback={<Loading />}>
            {props.appChildren}
            {props.children}
          </Suspense>
        </AppShellProviders>
      </SessionImagePromptProvider>
    </PromptProvider>
  )
}

export function AppBaseProviders(props: ParentProps<{ locale?: Locale }>) {
  return (
    <MetaProvider>
      <Font />
      <ThemeProvider
        onThemeApplied={(_, mode) => {
          void window.api?.setTitlebar?.({ mode })
        }}
      >
        <LanguageProvider locale={props.locale}>
          <UiI18nBridge>
            <ErrorBoundary
              fallback={(error) => {
                // Page-level boundary: count the crash toward extension
                // crash-strike safe mode when an extension failure was
                // observed this launch.
                notifyExtensionPageError()
                return <ErrorPage error={error} />
              }}
            >
              <CrashProbe />
              <QueryProvider>
                <DialogProvider>
                  <MarkedProviderWithNativeParser>
                    <FileComponentProvider component={File}>{props.children}</FileComponentProvider>
                  </MarkedProviderWithNativeParser>
                </DialogProvider>
              </QueryProvider>
            </ErrorBoundary>
          </UiI18nBridge>
        </LanguageProvider>
      </ThemeProvider>
    </MetaProvider>
  )
}

const effectMinDuration =
  (duration: Duration.Input) =>
  <A, E, R>(e: Effect.Effect<A, E, R>) =>
    Effect.all([e, Effect.sleep(duration)], { concurrency: "unbounded" }).pipe(Effect.map((v) => v[0]))

function ConnectionGate(props: ParentProps<{ disableHealthCheck?: boolean | Accessor<boolean> }>) {
  const server = useServer()
  const checkServerHealth = useCheckServerHealth()
  const [store, setStore] = createStore({
    message: "",
  })
  let sent = false
  const disabled = () =>
    typeof props.disableHealthCheck === "function" ? props.disableHealthCheck() : props.disableHealthCheck

  const [checkMode, setCheckMode] = createSignal<"blocking" | "background">("blocking")

  // performs repeated health check with a grace period for
  // non-http connections, otherwise fails instantly
  const [startupHealthCheck, healthCheckActions] = createResource(() =>
    disabled()
      ? true
      : Effect.gen(function* () {
          if (!server.current) return true
          const { http, type } = server.current

          while (true) {
            const res = yield* Effect.promise(() => checkServerHealth(http))
            setStore("message", res.message ?? "")
            if (res.healthy) return true
            if (checkMode() === "background" || type === "http") return false
          }
        }).pipe(
          effectMinDuration(checkMode() === "blocking" ? "1.2 seconds" : 0),
          Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.succeed(false) }),
          Effect.ensuring(Effect.sync(() => setCheckMode("background"))),
          Effect.runPromise,
        ),
  )

  createEffect(() => {
    if (sent) return
    if (startupHealthCheck.loading) return
    if (!startupHealthCheck()) return
    sent = true
    queueMicrotask(() => window.dispatchEvent(new CustomEvent("opencode:startup-ready")))
  })

  return (
    <Show
      when={checkMode() === "blocking" ? !startupHealthCheck.loading : startupHealthCheck.state !== "pending"}
      fallback={
        <div class="h-dvh w-screen flex flex-col items-center justify-center bg-background-base">
          <Splash class="w-16 h-20 opacity-50 animate-pulse" />
        </div>
      }
    >
      <Show
        when={startupHealthCheck()}
        fallback={
          <ConnectionError
            message={() => store.message}
            onRetry={() => {
              if (checkMode() === "background") healthCheckActions.refetch()
            }}
            onServerSelected={(key) => {
              setCheckMode("blocking")
              server.setActive(key)
              healthCheckActions.refetch()
            }}
          />
        }
      >
        {props.children}
      </Show>
    </Show>
  )
}

function ConnectionError(props: {
  message?: Accessor<string>
  onRetry?: () => void
  onServerSelected?: (key: ServerConnection.Key) => void
}) {
  const language = useLanguage()
  const server = useServer()
  const others = () => server.list.filter((s) => ServerConnection.key(s) !== server.key)
  const name = createMemo(() => server.name || server.key)
  const serverToken = "\u0000server\u0000"
  const unreachable = createMemo(() => language.t("app.server.unreachable", { server: serverToken }).split(serverToken))

  const timer = setInterval(() => props.onRetry?.(), 1000)
  onCleanup(() => clearInterval(timer))

  return (
    <div class="h-dvh w-screen flex flex-col items-center justify-center bg-background-base gap-6 p-6">
      <div class="flex flex-col items-center max-w-md text-center">
        <Splash class="w-12 h-15 mb-4" />
        <p class="text-14-regular text-text-base">
          {unreachable()[0]}
          <span class="text-text-strong font-medium">{name()}</span>
          {unreachable()[1]}
        </p>
        <p class="mt-1 text-12-regular text-text-weak">{language.t("app.server.retrying")}</p>
        <Show when={props.message?.()}>
          <p class="mt-2 text-12-regular text-text-danger break-words">{props.message?.()}</p>
        </Show>
      </div>
      <Show when={others().length > 0}>
        <div class="flex flex-col gap-2 w-full max-w-sm">
          <span class="text-12-regular text-text-base text-center">{language.t("app.server.otherServers")}</span>
          <div class="flex flex-col gap-1 bg-surface-base rounded-lg p-2">
            <For each={others()}>
              {(conn) => {
                const key = ServerConnection.key(conn)
                return (
                  <button
                    type="button"
                    class="flex items-center gap-3 w-full px-3 py-2 rounded-md hover:bg-surface-raised-base-hover transition-colors text-left"
                    onClick={() => props.onServerSelected?.(key)}
                  >
                    <span class="text-14-regular text-text-strong truncate">{serverName(conn)}</span>
                  </button>
                )
              }}
            </For>
          </div>
        </div>
      </Show>
    </div>
  )
}

function ServerScopedApp(
  props: ParentProps<{ disableHealthCheck?: boolean | Accessor<boolean>; router?: Component<BaseRouterProps> }>,
) {
  const server = useServer()
  return (
    <Show when={server.current}>
      <ConnectionGate disableHealthCheck={props.disableHealthCheck}>
        <GlobalSDKProvider>
          <SessionGraphProvider>
            <GlobalSyncProvider>
              <Dynamic
                component={props.router ?? Router}
                root={(routerProps) => <RouterRoot appChildren={props.children}>{routerProps.children}</RouterRoot>}
              >
                <Route path="/" component={HomeRoute} />
                <Route path="/scheduled" component={Scheduled} />
                <Route path="/project-tasks" component={ProjectTasks} />
                <Route path="/config" component={GlobalConfigRoute} />
                <Route path="/:dir" component={DirectoryLayout}>
                  <Route path="/" component={ProjectIndexRoute} />
                  <Route path="/session" component={ProjectIndexRoute} />
                  {/* One <Route> for drafts and sessions: Solid Router keys route
                      components by route definition, so promoting a draft into its
                      session keeps the same SessionRoute (timeline, composer, toolbar). */}
                  <Route path={["/session/new/:draftID", "/session/:id"]} component={SessionRoute} />
                  <Route path="/scheduled" component={Scheduled} />
                  <Route path="/project-tasks" component={ProjectTasks} />
                  <Route path="/config" component={ConfigRoute} />
                </Route>
              </Dynamic>
            </GlobalSyncProvider>
          </SessionGraphProvider>
        </GlobalSDKProvider>
      </ConnectionGate>
    </Show>
  )
}

export function AppInterface(props: {
  children?: JSX.Element
  defaultServer: ServerConnection.Key
  servers?: Array<ServerConnection.Any>
  router?: Component<BaseRouterProps>
  disableHealthCheck?: boolean | Accessor<boolean>
}) {
  return (
    <ServerProvider defaultServer={props.defaultServer} servers={props.servers}>
      <OpenAppsProvider>
        <ServerScopedApp disableHealthCheck={props.disableHealthCheck} router={props.router}>
          {props.children}
        </ServerScopedApp>
      </OpenAppsProvider>
    </ServerProvider>
  )
}
