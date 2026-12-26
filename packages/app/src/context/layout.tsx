import { createStore, produce } from "solid-js/store"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { batch, createEffect, createMemo, createSignal, onCleanup, onMount, untrack, type Accessor } from "solid-js"
import { createSimpleContext } from "@opencode-ai/ui/context"
import {
  disposeFileViewerTabState,
  fileViewerTabDirty,
  fileViewerTabKey,
  saveFileViewerTab,
} from "@opencode-ai/ui/file-viewer-registry"
import { showToast } from "@opencode-ai/ui/toast"
import { useGlobalSync } from "./global-sync"
import { useGlobalSDK } from "./global-sdk"
import { projectsKey, ServerConnection, useServer } from "./server"
import { usePlatform } from "./platform"
import { Project } from "@opencode-ai/sdk/v2"
import { Persist, persisted, removePersisted } from "@/utils/persist"
import { decode64 } from "@/utils/base64"
import { same } from "@/utils/same"
import { isExtraAgentDirectory, mainDomain } from "@/pages/layout/extra-agents"
import { sameWorkspacePath, workspaceKey, workspacePathContext } from "@/pages/layout/helpers"
import { sessionTabServer } from "./session-tab-owner"
import { createScrollPersistence, type SessionScroll } from "./layout-scroll"
import { useLanguage } from "@/context/language"
import { createPathHelpers } from "./file/path"
import type { PathContext } from "@opencode-ai/core/util/path"
import { removeSessionTabSubtree } from "@/components/session/session-bar-parent"
import { restoreRightPanel, toggleRightPanel, rightPanelGeometry, type RightPanel } from "./right-panel"
import { browserApi } from "@/browser/types"
import { createBrowserTabs, OPEN_TAB_EVENT } from "@/browser/tabs"
import { isExtensionPanelTab } from "@/extensions/panel-tab"
import { evictExtensionPanelTab } from "@/extensions/panel-registry"

const AVATAR_COLOR_KEYS = ["pink", "mint", "orange", "purple", "cyan", "lime"] as const
const DEFAULT_PANEL_WIDTH = 344
const DEFAULT_SESSION_WIDTH = 600
const DEFAULT_TERMINAL_HEIGHT = 280
const DEFAULT_BROWSER_HEIGHT = 420
export type AvatarColorKey = (typeof AVATAR_COLOR_KEYS)[number]

export function getAvatarColors(key?: string) {
  if (key && AVATAR_COLOR_KEYS.includes(key as AvatarColorKey)) {
    return {
      background: `var(--avatar-background-${key})`,
      foreground: `var(--avatar-text-${key})`,
    }
  }
  return {
    background: "var(--surface-info-base)",
    foreground: "var(--text-base)",
  }
}

type SessionTabs = {
  active?: string
  all: string[]
}

/** A single entry in the global session tabs bar (one tab per open session). */
export type SessionBarTab = {
  directory: string
  id: string
  title?: string
  parentID?: string | null
  /** Connection key of the server that owns the session (see session-tab-owner.ts) */
  server?: string
}

/** A local-only new-session tab. It becomes a SessionBarTab after the first successful submit. */
export type SessionBarDraft = {
  id: string
  directory: string
  /** Connection key of the server the session will be created on */
  server?: string
}

// Session IDs are database primary keys and are globally unique. Including the
// route directory here lets a stale/wrong route render the same session twice.
export const sessionBarKey = (tab: Pick<SessionBarTab, "directory" | "id">) => tab.id

/** Normalize untrusted persisted tabs before they enter the unique runtime collection. */
export function dedupePersistedSessionBarTabs(tabs: SessionBarTab[]): SessionBarTab[] {
  const result: SessionBarTab[] = []
  const indexes = new Map<string, number>()
  let changed = false

  for (const tab of tabs) {
    const key = sessionBarKey(tab)
    const index = indexes.get(key)
    if (index === undefined) {
      indexes.set(key, result.length)
      result.push(tab)
      continue
    }

    changed = true
    const previous = result[index]
    result[index] = {
      ...previous,
      title: tab.title ?? previous.title,
      parentID: tab.parentID === undefined ? previous.parentID : tab.parentID,
    }
  }

  if (changed) {
    console.debug(`[session-bar] dedupe tabs before=${tabs.length} after=${result.length}`)
  }
  // Migration is allowed to write a repaired value, but a clean persisted value
  // must retain identity so hydration does not trigger an unnecessary rewrite.
  return changed ? result : tabs
}

export function updateSessionBarTabInfo(
  tabs: SessionBarTab[],
  id: string,
  info: { directory?: string; title?: string; parentID?: string | null },
): SessionBarTab[] {
  const index = tabs.findIndex((tab) => tab.id === id)
  if (index === -1) return tabs

  const tab = tabs[index]
  const next = {
    ...tab,
    directory: info.directory || tab.directory,
    title: info.title ?? tab.title,
    parentID: info.parentID === undefined ? tab.parentID : info.parentID,
  }
  if (next.directory === tab.directory && next.title === tab.title && next.parentID === tab.parentID) {
    return tabs
  }

  const result = tabs.slice()
  result[index] = next
  return result
}

export function openSessionBarTab(tabs: SessionBarTab[], tab: SessionBarTab, limit = MAX_SESSION_BAR_TABS) {
  const key = sessionBarKey(tab)
  const index = tabs.findIndex((item) => sessionBarKey(item) === key)
  if (index !== -1) {
    const current = tabs[index]
    const title = tab.title ?? current.title
    const parentID = tab.parentID === undefined ? current.parentID : tab.parentID
    // The first known owner sticks: session ids are unique per server, and a
    // route observed mid server-switch must not re-home an existing tab.
    const server = current.server ?? tab.server
    if (title === current.title && parentID === current.parentID && server === current.server) return tabs
    const next = tabs.slice()
    next[index] = { ...current, title, parentID, ...(server ? { server } : {}) }
    return next
  }

  const next = [...tabs, tab]
  return next.length <= limit ? next : next.slice(next.length - limit)
}

export function addSessionBarDraft(drafts: readonly SessionBarDraft[], draft: SessionBarDraft) {
  if (!draft.directory || drafts.some((item) => item.id === draft.id)) return [...drafts]
  return [...drafts, draft]
}

export function removeSessionBarDraft(drafts: readonly SessionBarDraft[], id: string) {
  return drafts.filter((item) => item.id !== id)
}

export function visibleSessionBarDrafts(stored: readonly SessionBarDraft[], closedID = "") {
  return closedID ? stored.filter((draft) => draft.id !== closedID) : [...stored]
}

export function cycleSessionBarIndex(length: number, activeIndex: number, delta: number) {
  if (length <= 0) return -1
  if (activeIndex < 0) return delta > 0 ? 0 : length - 1
  return (activeIndex + delta + length) % length
}

const MAX_SESSION_BAR_TABS = 30

type SessionView = {
  scroll: Record<string, SessionScroll>
  reviewOpen?: string[]
  pendingMessage?: string
  pendingMessageAt?: number
}

type TabHandoff = {
  dir: string
  id: string
  at: number
  /** Draft identity and route directory the promotion started from. */
  draftID: string
  draftDir?: string
}

export type LocalProject = Partial<Project> & {
  worktree: string
  expanded: boolean
  /** Rail only: which server the tile belongs to when several servers are merged */
  railServer?: { key: string; label: string; ssh: boolean; active: boolean }
}

export function resolveRailProjects<T>(input: { current: boolean; main: boolean; live: T[]; cached: T[] }) {
  // The live list is authoritative in the main OpenCode domain. Using the
  // cache to merge existence here can leave the rail stale after open/close.
  if (!input.current || input.main) return input.live
  return input.cached
}

export type ReviewDiffStyle = "unified" | "split"

function createGitForm() {
  return createStore({
    message: "",
    overrides: {} as Record<string, boolean>,
    busy: false,
    notice: undefined as { text: string; error?: string } | undefined,
  })
}

// The project rail should survive OpenClaw toggles even when server-backed contexts hot-swap.
const [rail, setRail] = createStore({
  projects: [] as LocalProject[],
  /** Last enriched rail per server bucket, shown for servers that are not active */
  byBucket: {} as Record<string, LocalProject[]>,
})

export function ensureSessionKey(key: string, touch: (key: string) => void, seed: (key: string) => void) {
  touch(key)
  seed(key)
  return key
}

export function createSessionKeyReader(sessionKey: string | Accessor<string>, ensure: (key: string) => void) {
  const key = typeof sessionKey === "function" ? sessionKey : () => sessionKey
  return () => {
    const value = key()
    ensure(value)
    return value
  }
}

export function pruneSessionKeys(input: {
  keep?: string
  max: number
  used: Map<string, number>
  view: string[]
  tabs: string[]
}) {
  if (!input.keep) return []

  const keys = new Set<string>([...input.view, ...input.tabs])
  if (keys.size <= input.max) return []

  const score = (key: string) => {
    if (key === input.keep) return Number.MAX_SAFE_INTEGER
    return input.used.get(key) ?? 0
  }

  return Array.from(keys)
    .sort((a, b) => score(b) - score(a))
    .slice(input.max)
}

function nextSessionTabsForOpen(current: SessionTabs | undefined, tab: string): SessionTabs {
  const all = current?.all ?? []
  if (tab === "review") return { all: all.filter((x) => x !== "review"), active: tab }
  if (tab === "context") return { all: [tab, ...all.filter((x) => x !== tab)], active: tab }
  if (!all.includes(tab)) return { all: [...all, tab], active: tab }
  return { all, active: tab }
}

/** File preview tabs exclude panel-only tabs like context/review. */
export const isSessionFileTab = (tab: string) => tab !== "context" && tab !== "review"

// File viewer save bridge (P2). Returns the action for closing a session tab:
// "block" when the tab's extension viewer holds unsaved edits, otherwise
// "dispose" (a clean file tab drops its viewer save state) or "allow" (not a
// file tab).
export function fileViewerTabCloseGuard(tab: string, session: string): "block" | "dispose" | "allow" {
  if (!isSessionFileTab(tab)) return "allow"
  const viewerKey = fileViewerTabKey(session, tab)
  if (fileViewerTabDirty(viewerKey)) return "block"
  disposeFileViewerTabState(viewerKey)
  return "dispose"
}

/** Collapse file preview after close when no file tabs remain. */
export const shouldAutoCollapseFilePreview = (remainingTabs: readonly string[]) => !remainingTabs.some(isSessionFileTab)

/** File editor text size (px) and line height bounds; also the steps of the style popover. */
export const FILE_EDITOR_FONT_SIZE = { min: 10, max: 24, step: 0.5, default: 13 } as const
export const FILE_EDITOR_LINE_HEIGHT = { min: 1.2, max: 2.4, step: 0.1, default: 1.65 } as const

export type FilePreviewLayout = { wrap: boolean; fontSize?: number; lineHeight?: number }

const inRange = (value: unknown, range: { min: number; max: number }) =>
  typeof value === "number" && Number.isFinite(value) && value >= range.min && value <= range.max

/**
 * Normalizes the persisted `filePreview` layout record. Older builds stored
 * `filePreview: { opened }` (now `rightPanel.active`); a boolean `wrap` and the
 * editor's in-range `fontSize` / `lineHeight` survive. Returning `undefined`
 * lets the store default (`wrap: true`) apply.
 */
export function migrateFilePreviewLayout(value: unknown): FilePreviewLayout | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const fontSize = inRange(record.fontSize, FILE_EDITOR_FONT_SIZE) ? (record.fontSize as number) : undefined
  const lineHeight = inRange(record.lineHeight, FILE_EDITOR_LINE_HEIGHT) ? (record.lineHeight as number) : undefined
  if (typeof record.wrap !== "boolean" && fontSize === undefined && lineHeight === undefined) return undefined
  const next: FilePreviewLayout = {
    wrap: typeof record.wrap === "boolean" ? record.wrap : true,
    ...(fontSize !== undefined ? { fontSize } : {}),
    ...(lineHeight !== undefined ? { lineHeight } : {}),
  }
  const keys = Object.keys(record)
  if (
    keys.length === Object.keys(next).length &&
    keys.every((key) => record[key] === next[key as keyof FilePreviewLayout])
  )
    return value as FilePreviewLayout
  return next
}

const sessionPath = (key: string, context: (directory: string) => PathContext) => {
  const dir = key.split("/")[0]
  if (!dir) return
  const root = decode64(dir)
  if (!root) return
  return createPathHelpers(
    () => root,
    () => context(root),
  )
}

const normalizeSessionTab = (path: ReturnType<typeof createPathHelpers> | undefined, tab: string) => {
  if (!tab.startsWith("file://")) return tab
  if (!path) return tab
  return path.normalizeTab(tab)
}

const normalizeSessionTabList = (path: ReturnType<typeof createPathHelpers> | undefined, all: string[]) => {
  const seen = new Set<string>()
  return all.flatMap((tab) => {
    const value = normalizeSessionTab(path, tab)
    if (seen.has(value)) return []
    seen.add(value)
    return [value]
  })
}

const normalizeStoredSessionTabs = (path: ReturnType<typeof sessionPath>, tabs: SessionTabs) => {
  return {
    all: normalizeSessionTabList(path, tabs.all),
    active: tabs.active ? normalizeSessionTab(path, tabs.active) : tabs.active,
  }
}

export const { use: useLayout, provider: LayoutProvider } = createSimpleContext({
  name: "Layout",
  init: () => {
    const globalSdk = useGlobalSDK()
    const globalSync = useGlobalSync()
    const server = useServer()
    const platform = usePlatform()
    const pathContext = (directory: string) =>
      workspacePathContext({ os: platform.os, isLocal: !!server.isLocal(), directory })
    const language = useLanguage()
    const isRecord = (value: unknown): value is Record<string, unknown> =>
      typeof value === "object" && value !== null && !Array.isArray(value)

    const migrate = (value: unknown) => {
      if (!isRecord(value)) return value

      const sidebar = value.sidebar
      const migratedSidebar = (() => {
        if (!isRecord(sidebar)) return sidebar
        if (typeof sidebar.workspaces !== "boolean") return sidebar
        return {
          ...sidebar,
          workspaces: {},
          workspacesDefault: sidebar.workspaces,
        }
      })()

      const review = value.review
      const fileTree = value.fileTree
      const migratedFileTree = (() => {
        if (!isRecord(fileTree)) return fileTree
        if (fileTree.tab === "changes" || fileTree.tab === "all") return fileTree

        const width = typeof fileTree.width === "number" ? fileTree.width : DEFAULT_PANEL_WIDTH
        const opened = typeof fileTree.opened === "boolean" ? fileTree.opened : true
        return {
          ...fileTree,
          opened,
          width: width === 260 ? DEFAULT_PANEL_WIDTH : width,
          tab: "changes",
        }
      })()

      const migratedReview = (() => {
        if (!isRecord(review)) return review
        if (typeof review.panelOpened === "boolean") return review

        const opened = isRecord(fileTree) && typeof fileTree.opened === "boolean" ? fileTree.opened : false
        return {
          ...review,
          panelOpened: opened,
        }
      })()

      const sessionTabs = value.sessionTabs
      const migratedSessionTabs = (() => {
        if (!isRecord(sessionTabs)) return sessionTabs

        let changed = false
        const next = Object.fromEntries(
          Object.entries(sessionTabs).map(([key, tabs]) => {
            if (!isRecord(tabs) || !Array.isArray(tabs.all)) return [key, tabs]

            const current = {
              all: tabs.all.filter((tab): tab is string => typeof tab === "string"),
              active: typeof tabs.active === "string" ? tabs.active : undefined,
            }
            const normalized = normalizeStoredSessionTabs(sessionPath(key, pathContext), current)
            if (current.all.length !== tabs.all.length) changed = true
            if (!same(current.all, normalized.all) || current.active !== normalized.active) changed = true
            if (tabs.active !== undefined && typeof tabs.active !== "string") changed = true
            return [key, normalized]
          }),
        )

        if (!changed) return sessionTabs
        return next
      })()

      const sessionBar = value.sessionBar
      const migratedSessionBar = (() => {
        if (!isRecord(sessionBar)) return sessionBar

        const storedTabs = Array.isArray(sessionBar.all) ? sessionBar.all : []
        const valid = storedTabs.filter(
          (tab): tab is SessionBarTab =>
            isRecord(tab) &&
            typeof tab.directory === "string" &&
            !!tab.directory &&
            typeof tab.id === "string" &&
            !!tab.id,
        )
        const all = dedupePersistedSessionBarTabs(valid)
        const storedDrafts = Array.isArray(sessionBar.drafts) ? sessionBar.drafts : []
        const drafts = storedDrafts.filter(
          (draft): draft is SessionBarDraft =>
            isRecord(draft) &&
            typeof draft.id === "string" &&
            !!draft.id &&
            typeof draft.directory === "string" &&
            !!draft.directory,
        )
        const uniqueDrafts = drafts.filter((draft, index) => drafts.findIndex((item) => item.id === draft.id) === index)
        if (
          valid.length === storedTabs.length &&
          same(valid, all) &&
          uniqueDrafts.length === storedDrafts.length &&
          same(uniqueDrafts, storedDrafts)
        )
          return sessionBar

        console.debug(
          `[session-bar] migrate persisted state tabs-before=${storedTabs.length} tabs-after=${all.length} invalid=${storedTabs.length - valid.length} drafts-before=${storedDrafts.length} drafts-after=${uniqueDrafts.length}`,
        )
        return { ...sessionBar, all, drafts: uniqueDrafts }
      })()

      const rightPanel = value.rightPanel
      const activePanel = restoreRightPanel({ ...value, review: migratedReview })
      const migratedRightPanel =
        isRecord(rightPanel) && rightPanel.active === activePanel ? rightPanel : { active: activePanel }
      if (migratedRightPanel !== rightPanel) console.debug(`[right-panel] migrated active=${activePanel}`)
      const cleanPanel = (panel: unknown, key: string) => {
        if (!isRecord(panel) || !(key in panel)) return panel
        const { [key]: _, ...rest } = panel
        return rest
      }
      const cleanReview = cleanPanel(migratedReview, "panelOpened")
      const cleanBrowser = cleanPanel(value.browser, "opened")
      const migratedFilePreview = migrateFilePreviewLayout(value.filePreview)
      if (migratedFilePreview !== value.filePreview)
        console.debug(`[file-preview] migrated layout wrap=${migratedFilePreview?.wrap ?? "default"}`)

      if (
        migratedSidebar === sidebar &&
        cleanReview === review &&
        cleanBrowser === value.browser &&
        migratedRightPanel === rightPanel &&
        migratedFilePreview === value.filePreview &&
        !("handoff" in value) &&
        migratedFileTree === fileTree &&
        migratedSessionTabs === sessionTabs &&
        migratedSessionBar === sessionBar
      ) {
        return value
      }

      // `handoff` was persisted before it moved to memory; drop the stale copy.
      const { handoff: _handoff, ...rest } = value
      return {
        ...rest,
        filePreview: migratedFilePreview,
        sidebar: migratedSidebar,
        rightPanel: migratedRightPanel,
        browser: cleanBrowser,
        review: cleanReview,
        fileTree: migratedFileTree,
        sessionTabs: migratedSessionTabs,
        sessionBar: migratedSessionBar,
      }
    }

    const target = Persist.global("layout", ["layout.v6"])
    const [store, setStore, _, ready] = persisted(
      { ...target, migrate },
      createStore({
        sidebar: {
          opened: false,
          width: DEFAULT_PANEL_WIDTH,
          workspaces: {} as Record<string, boolean>,
          workspacesDefault: false,
        },
        terminal: {
          height: DEFAULT_TERMINAL_HEIGHT,
          opened: false,
        },
        browser: {
          height: DEFAULT_BROWSER_HEIGHT,
        },
        review: {
          diffStyle: "split" as ReviewDiffStyle,
        },
        rightPanel: {
          active: "review" as RightPanel,
        },
        fileTree: {
          opened: true,
          width: DEFAULT_PANEL_WIDTH,
          tab: "changes" as "changes" | "all",
        },
        filePreview: {
          wrap: true,
        } as FilePreviewLayout,
        session: {
          width: DEFAULT_SESSION_WIDTH,
        },
        mobileSidebar: {
          opened: false,
        },
        sessionTabs: {} as Record<string, SessionTabs>,
        sessionView: {} as Record<string, SessionView>,
        sessionBar: {
          all: [] as SessionBarTab[],
          drafts: [] as SessionBarDraft[],
        },
      }),
    )

    const MAX_SESSION_KEYS = 50
    const PENDING_MESSAGE_TTL_MS = 2 * 60 * 1000
    const setRightPanel = (active: RightPanel) => {
      const previous = store.rightPanel.active
      if (previous === active) return
      setStore("rightPanel", "active", active)
      console.debug(`[right-panel] switch from=${previous} to=${active}`)
    }
    const browserTabs = createBrowserTabs({
      api: browserApi(),
      reveal: () => setRightPanel("browser"),
      onEmpty: () => {
        console.debug(`[right-panel] browser tabs empty active=${store.rightPanel.active}`)
        if (store.rightPanel.active === "browser") setRightPanel("none")
      },
    })
    const rightPanelSize = createMemo(() =>
      rightPanelGeometry(
        store.rightPanel.active,
        store.fileTree?.opened ?? true,
        store.session?.width ?? DEFAULT_SESSION_WIDTH,
        store.fileTree?.width ?? DEFAULT_PANEL_WIDTH,
      ),
    )
    onMount(() => {
      browserTabs.start()
      const openTab = (event: Event) => {
        const url = (event as CustomEvent<unknown>).detail
        if (typeof url !== "string") return
        setRightPanel("browser")
        browserTabs.addUserTab(url)
      }
      window.addEventListener(OPEN_TAB_EVENT, openTab)
      onCleanup(() => window.removeEventListener(OPEN_TAB_EVENT, openTab))
    })
    onCleanup(browserTabs.dispose)

    // Transient sidebar selection may differ from the project owning the current route.
    const [sidebarProject, setSidebarProject] = createSignal<string | undefined>()
    const [sidebarReveal, setSidebarReveal] = createSignal<{ directory: string; sessionID: string }>()
    const usage = {
      active: undefined as string | undefined,
      pruned: false,
      used: new Map<string, number>(),
    }

    const SESSION_STATE_KEYS = [
      { key: "prompt", legacy: "prompt", version: "v2" },
      { key: "terminal", legacy: "terminal", version: "v1" },
      { key: "file-view", legacy: "file", version: "v1" },
    ] as const

    const dropSessionState = (keys: string[]) => {
      for (const key of keys) {
        const parts = key.split("/")
        const dir = parts[0]
        const session = parts[1]
        if (!dir) continue
        const context = workspacePathContext({ os: platform.os, isLocal: !!server.isLocal(), directory: dir })

        for (const entry of SESSION_STATE_KEYS) {
          const target = session
            ? Persist.session(dir, session, entry.key, undefined, context)
            : Persist.workspace(dir, entry.key, undefined, context)
          void removePersisted(target, platform)

          const legacyKey = `${dir}/${entry.legacy}${session ? "/" + session : ""}.${entry.version}`
          void removePersisted({ key: legacyKey }, platform)
        }
      }
    }

    function prune(keep?: string) {
      const drop = pruneSessionKeys({
        keep,
        max: MAX_SESSION_KEYS,
        used: usage.used,
        view: Object.keys(store.sessionView),
        tabs: Object.keys(store.sessionTabs),
      })
      if (drop.length === 0) return

      setStore(
        produce((draft) => {
          for (const key of drop) {
            delete draft.sessionView[key]
            delete draft.sessionTabs[key]
          }
        }),
      )

      scroll.drop(drop)
      dropSessionState(drop)

      for (const key of drop) {
        usage.used.delete(key)
      }
    }

    function touch(sessionKey: string) {
      usage.active = sessionKey
      usage.used.set(sessionKey, Date.now())

      if (!ready()) return
      if (usage.pruned) return

      usage.pruned = true
      prune(sessionKey)
    }

    const scroll = createScrollPersistence({
      debounceMs: 250,
      getSnapshot: (sessionKey) => store.sessionView[sessionKey]?.scroll,
      onFlush: (sessionKey, next) => {
        const current = store.sessionView[sessionKey]
        const keep = usage.active ?? sessionKey
        if (!current) {
          setStore("sessionView", sessionKey, { scroll: next })
          prune(keep)
          return
        }

        setStore("sessionView", sessionKey, "scroll", (prev) => ({ ...(prev ?? {}), ...next }))
        prune(keep)
      },
    })

    const ensureKey = (key: string) => ensureSessionKey(key, touch, (sessionKey) => scroll.seed(sessionKey))

    createEffect(() => {
      if (!ready()) return
      if (usage.pruned) return
      const active = usage.active
      if (!active) return
      usage.pruned = true
      prune(active)
    })

    onMount(() => {
      const flush = () => batch(() => scroll.flushAll())
      const handleVisibility = () => {
        if (document.visibilityState !== "hidden") return
        flush()
      }

      window.addEventListener("pagehide", flush)
      document.addEventListener("visibilitychange", handleVisibility)

      onCleanup(() => {
        window.removeEventListener("pagehide", flush)
        document.removeEventListener("visibilitychange", handleVisibility)
        scroll.dispose()
      })
    })

    const [colors, setColors] = createStore<Record<string, AvatarColorKey>>({})
    const colorRequested = new Map<string, AvatarColorKey>()
    const colorBooted = new Set<string>()

    function pickAvailableColor(used: Set<string>): AvatarColorKey {
      const available = AVATAR_COLOR_KEYS.filter((c) => !used.has(c))
      if (available.length === 0) return AVATAR_COLOR_KEYS[Math.floor(Math.random() * AVATAR_COLOR_KEYS.length)]
      return available[Math.floor(Math.random() * available.length)]
    }

    function enrich(project: { worktree: string; expanded: boolean }) {
      const [childStore] = globalSync.child(project.worktree, { bootstrap: false })
      const projectID = childStore.project
      // Root entries in the rail are keyed by worktree. Prefer matching metadata
      // by worktree so a stale childStore.project id cannot graft another
      // project's sandboxes onto this tile and create a false "selected" state.
      const metadata =
        globalSync.data.project.find((x) => x.worktree === project.worktree) ??
        (projectID ? globalSync.data.project.find((x) => x.id === projectID) : undefined) ??
        Object.values(globalSync.data.projectByDomain)
          .flat()
          .filter((x): x is NonNullable<typeof x> => Boolean(x))
          .find((x) => x.worktree === project.worktree) ??
        (projectID
          ? Object.values(globalSync.data.projectByDomain)
              .flat()
              .filter((x): x is NonNullable<typeof x> => Boolean(x))
              .find((x) => x.id === projectID)
          : undefined)

      const local = childStore.projectMeta
      const localOverride =
        local?.name !== undefined ||
        local?.commands?.start !== undefined ||
        local?.icon?.override !== undefined ||
        local?.icon?.color !== undefined

      const base = {
        ...(metadata ?? {}),
        ...project,
        icon: {
          url: metadata?.icon?.url,
          override: metadata?.icon?.override ?? childStore.icon,
          color: metadata?.icon?.color,
        },
      }

      const isGlobal = projectID === "global" || (metadata?.id === undefined && localOverride)
      if (!isGlobal) return base

      return {
        ...base,
        id: base.id ?? "global",
        name: local?.name,
        commands: local?.commands,
        icon: {
          url: base.icon?.url,
          override: local?.icon?.override,
          color: local?.icon?.color,
        },
      }
    }

    const roots = createMemo(() => {
      const map = new Map<string, string>()
      const allProjects = Object.values(globalSync.data.projectByDomain)
        .flat()
        .filter((x): x is NonNullable<typeof x> => Boolean(x))
      const worktrees = new Set(allProjects.map((project) => workspaceKey(project.worktree)))
      for (const project of allProjects) {
        const sandboxes = project.sandboxes ?? []
        for (const sandbox of sandboxes) {
          const key = workspaceKey(sandbox)
          if (worktrees.has(key)) {
            console.debug("[layout] ignoring sandbox root alias for project worktree", {
              sandbox,
              root: project.worktree,
            })
            continue
          }
          map.set(sandbox, project.worktree)
        }
      }
      return map
    })

    const rootFor = (directory: string) => {
      const map = roots()
      if (map.size === 0) return directory

      const visited = new Set<string>()
      const chain = [directory]

      while (chain.length) {
        const current = chain[chain.length - 1]
        if (!current) return directory

        const next = map.get(current)
        if (!next) return current

        if (visited.has(next)) return directory
        visited.add(next)
        chain.push(next)
      }

      return directory
    }

    createEffect(() => {
      const projects = server.projects.list()
      const seen = new Set(projects.map((project) => project.worktree))

      batch(() => {
        for (const project of projects) {
          const root = rootFor(project.worktree)
          if (root === project.worktree) continue

          server.projects.close(project.worktree)

          if (!seen.has(root)) {
            server.projects.open(root)
            seen.add(root)
          }

          if (project.expanded) server.projects.expand(root)
        }
      })
    })

    const enriched = createMemo(() => {
      const next = server.projects.list().map(enrich)
      console.debug(`[layout] rail enriched recompute count=${next.length}`)
      return next
    })
    const list = createMemo(() => {
      const projects = enriched()
      // During a server switch the enriched() data transiently loses server-provided
      // icon metadata while the new backend bootstraps.  Use the rail cache (which
      // survives the switch) as a tertiary colour fallback so the first synchronous
      // memo evaluation already carries correct colours, preventing a visible flash
      // even before the corrective effects have a chance to run.
      const cachedColors = untrack(() => {
        const rp = rail.projects
        if (rp.length === 0) return undefined
        const m = new Map<string, string>()
        for (const p of rp) {
          if (p.icon?.color) m.set(p.worktree, p.icon.color)
        }
        return m.size > 0 ? m : undefined
      })
      return projects
        .filter((project) => !isExtraAgentDirectory(project.worktree))
        .map((project) => {
          const color = project.icon?.color ?? colors[project.worktree] ?? cachedColors?.get(project.worktree)
          if (!color) return project
          const icon = project.icon ? { ...project.icon, color } : { color }
          return { ...project, icon }
        })
    })

    createEffect(() => {
      const current = server.current
      const projects = list()
      if (!current || server.domain !== mainDomain) {
        console.debug(
          `[project-rail] skip-cache-sync domain=${server.domain} hasCurrent=${current ? 1 : 0} list=${projects.length}`,
        )
        return
      }
      // Keep the rail cache in sync with list() so that visible() can stabilise
      // project order across server switches and so the rail cache is available as
      // a colour fallback inside list() and the colour-assignment effect below.
      const before = rail.projects.length
      setRail("projects", projects)
      const bucket = projectsKey(ServerConnection.key(current))
      if (bucket) setRail("byBucket", bucket, projects)
      if (before !== projects.length) {
        console.debug(
          `[project-rail] cache-sync before=${before} after=${projects.length} worktrees=${projects.map((p) => p.worktree).join("|")}`,
        )
      }
    })

    createEffect(() => {
      const projects = enriched()
      if (projects.length === 0) return
      if (!globalSync.ready) return

      for (const project of projects) {
        if (!project.id) continue
        if (project.id === "global") continue
        globalSync.project.icon(project.worktree, project.icon?.override)
      }
    })

    createEffect(() => {
      if (server.domain !== mainDomain) return
      const projects = enriched()
      if (projects.length === 0) return

      for (const project of projects) {
        if (project.icon?.color) colorRequested.delete(project.worktree)
      }

      // When server-provided metadata is transiently lost (e.g. after a server
      // switch from OpenClaw), use the rail cache to recover previously known
      // colours instead of picking new random ones.
      const cachedColors = untrack(() => {
        const rp = rail.projects
        if (rp.length === 0) return undefined
        const m = new Map<string, string>()
        for (const p of rp) {
          if (p.icon?.color) m.set(p.worktree, p.icon.color)
        }
        return m.size > 0 ? m : undefined
      })

      const used = new Set<string>()
      for (const project of projects) {
        const color = project.icon?.color ?? colors[project.worktree] ?? cachedColors?.get(project.worktree)
        if (color) used.add(color)
      }

      // Batch all setColors writes so list() re-evaluates once, not N times.
      const pending: Array<[string, AvatarColorKey]> = []
      for (const project of projects) {
        if (project.icon?.color) continue
        const worktree = project.worktree
        const existing = colors[worktree] ?? (cachedColors?.get(worktree) as AvatarColorKey | undefined)
        if (!existing && colorBooted.has(worktree)) continue
        const color = existing ?? pickAvailableColor(used)
        if (!colors[worktree]) {
          used.add(color)
          pending.push([worktree, color as AvatarColorKey])
        }
      }
      if (pending.length > 0) {
        batch(() => {
          for (const [worktree, color] of pending) setColors(worktree, color)
        })
      }

      for (const project of projects) {
        if (project.icon?.color) continue
        const worktree = project.worktree
        const color = colors[worktree]
        if (!color || !project.id) continue

        const requested = colorRequested.get(worktree)
        if (requested === color) continue
        colorRequested.set(worktree, color)
        colorBooted.add(worktree)

        if (project.id === "global") {
          globalSync.project.meta(worktree, { icon: { color } })
          continue
        }

        void globalSdk.client.project
          .update({ projectID: project.id, directory: worktree, icon: { color } })
          .catch(() => {
            if (colorRequested.get(worktree) === color) colorRequested.delete(worktree)
          })
      }
    })

    // Main-domain tabs belong to the active main server; extra-agent tabs are
    // routed by directory instead (see domainFromDirectory).
    const currentTabServer = () => (server.domain === mainDomain && server.current ? server.key : undefined)

    const railProjects = createMemo(() => {
      const current = server.current
      const next = list()
      const cached = rail.projects
      return resolveRailProjects<LocalProject>({
        current: !!current,
        main: server.domain === mainDomain,
        live: next,
        cached,
      })
    })

    const gitForms = new Map<string, ReturnType<typeof createGitForm>>()

    return {
      ready,
      gitForm(worktree: string) {
        const existing = gitForms.get(worktree)
        if (existing) return existing
        const form = createGitForm()
        gitForms.set(worktree, form)
        return form
      },
      sessionBar: {
        all: createMemo(() => store.sessionBar?.all ?? []),
        drafts: createMemo(() => store.sessionBar?.drafts ?? []),
        /** Open (or focus) a session tab. Session IDs are globally unique. */
        open(directory: string, id: string, title?: string, parentID?: string | null, owner?: string) {
          const stamp = owner ?? currentTabServer()
          setStore("sessionBar", "all", (prev) => {
            const current = prev ?? []
            const key = sessionBarKey({ directory, id })
            const existing = current.find((tab) => sessionBarKey(tab) === key)
            if (existing) {
              if (workspaceKey(existing.directory) !== workspaceKey(directory)) {
                console.warn(
                  `[session-bar] prevented duplicate session id=${id} existing-directory=${existing.directory} requested-directory=${directory}`,
                )
              }
            }
            return openSessionBarTab(current, { directory, id, title, parentID, ...(stamp ? { server: stamp } : {}) })
          })
        },
        /** Owning server of a tab or draft; undefined when it cannot be determined. */
        owner(tab: { directory: string; server?: string }) {
          return sessionTabServer(tab, server.projects.buckets())
        },
        /** Record the owner of tabs that predate the `server` field once a server confirms them. */
        claim(ids: string[], owner: string) {
          const wanted = new Set(ids)
          const all = store.sessionBar?.all ?? []
          if (!all.some((tab) => wanted.has(tab.id) && !tab.server)) return
          console.debug(`[session-bar] claim owner=${owner} ids=${ids.join(",")}`)
          setStore("sessionBar", "all", (prev) =>
            (prev ?? []).map((tab) => (wanted.has(tab.id) && !tab.server ? { ...tab, server: owner } : tab)),
          )
        },
        openDraft(input: SessionBarDraft) {
          const stamp = input.server ?? currentTabServer()
          const draft = stamp ? { ...input, server: stamp } : input
          const before = store.sessionBar?.drafts ?? []
          const next = addSessionBarDraft(before, draft)
          if (next.length === before.length) {
            console.debug(
              `[session-bar] draft open skip existing id=${draft.id} directory=${draft.directory} count=${before.length}`,
            )
            return draft
          }
          console.debug(
            `[session-bar] draft open id=${draft.id} directory=${draft.directory} before=${before.length} after=${next.length}`,
          )
          setStore("sessionBar", "drafts", next)
          return draft
        },
        moveDraftTabs(draft: SessionBarDraft, tab: SessionBarTab) {
          const from = `${base64Encode(draft.directory)}/${draft.id}`
          const to = `${base64Encode(tab.directory)}/${tab.id}`
          const source = store.sessionTabs[from]
          if (!source || (source.all.length === 0 && !source.active)) return
          const target = store.sessionTabs[to]
          if (target && (target.all.length > 0 || target.active)) {
            console.debug(`[draft-handoff] keep session file tabs session=${tab.id} draft=${draft.id}`)
            return
          }
          const next = normalizeStoredSessionTabs(sessionPath(to, pathContext), source)
          const active = next.active && next.all.includes(next.active) ? next.active : next.all[0]
          setStore(
            "sessionTabs",
            produce((all) => {
              all[to] = { all: next.all, active }
              delete all[from]
            }),
          )
          console.debug(`[draft-handoff] moved file tabs session=${tab.id} draft=${draft.id} count=${next.all.length}`)
        },
        closeDraft(id: string) {
          const before = store.sessionBar?.drafts ?? []
          const draft = before.find((item) => item.id === id)
          const next = removeSessionBarDraft(before, id)
          if (next.length === before.length) {
            console.debug(`[session-bar] draft close skip missing id=${id} count=${before.length}`)
            return
          }
          console.debug(
            `[session-bar] draft close id=${id} directory=${draft?.directory ?? "unknown"} before=${before.length} after=${next.length}`,
          )
          setStore("sessionBar", "drafts", next)
        },
        close(directory: string, id: string) {
          setStore("sessionBar", "all", (prev) => {
            const next = removeSessionTabSubtree(prev ?? [], directory, id)
            console.debug(
              `[session-bar] store close id=${id} directory=${directory} before=${prev?.length ?? 0} after=${next.length}`,
            )
            return next
          })
        },
        closeAll(targets: Array<Pick<SessionBarTab, "directory" | "id">>) {
          const keys = new Set(targets.map((tab) => sessionBarKey(tab)))
          if (keys.size === 0) return
          setStore("sessionBar", "all", (prev) => {
            const next = (prev ?? []).filter((tab) => !keys.has(sessionBarKey(tab)))
            console.debug(
              `[session-bar] store closeAll count=${keys.size} before=${prev?.length ?? 0} after=${next.length}`,
            )
            return next
          })
        },
        setOrder(tabKeys: string[]) {
          setStore("sessionBar", "all", (prev) => {
            const all = prev ?? []
            const byKey = new Map(all.map((tab) => [sessionBarKey(tab), tab] as const))
            const ordered = tabKeys.flatMap((key) => {
              const tab = byKey.get(key)
              if (!tab) return []
              byKey.delete(key)
              return [tab]
            })
            return [...ordered, ...byKey.values()]
          })
        },
        setInfo(directory: string, id: string, info: { directory?: string; title?: string; parentID: string | null }) {
          let targetDirectory: string | undefined
          setStore("sessionBar", "all", (prev) => {
            const current = prev ?? []
            const existing = current.find((tab) => tab.id === id)
            if (!existing) return current
            if (!info.directory && !sameWorkspacePath(existing.directory, directory)) {
              console.warn(
                `[session-bar] ignored stale metadata id=${id} current-directory=${existing.directory} source-directory=${directory}`,
              )
              return current
            }
            const next = updateSessionBarTabInfo(current, id, info)
            targetDirectory = next.find((tab) => tab.id === id)?.directory
            if (existing && info.directory && workspaceKey(existing.directory) !== workspaceKey(info.directory)) {
              console.warn(
                `[session-bar] repaired session directory id=${id} from=${existing.directory} to=${info.directory} source=${directory}`,
              )
            }
            return next
          })
          return targetDirectory
        },
      },
      projects: {
        list,
        rail: railProjects,
        railCache: (bucket: string) => rail.byBucket[bucket] ?? [],
        visible: createMemo(() => {
          // Deprecated alias. Prefer rail() for the normal OpenCode project rail,
          // and keep list() for the plain filtered project collection.
          return railProjects()
        }),
        open(directory: string) {
          const root = rootFor(directory)
          const registerBackendProject = () => {
            if (platform.remoteMode) {
              console.debug("[project-open] remote project uses directory-scoped reads; skipping host registration")
              return
            }
            void globalSdk.client.project
              .open({ directory: root })
              .catch((error) => console.error(`[project-open] backend registration failed directory=${root}`, error))
          }
          const existing = server.projects.list().find((x) => sameWorkspacePath(x.worktree, root))
          if (existing) {
            console.debug(
              `[project-open] layout skip-existing directory=${directory} root=${root} worktree=${existing.worktree}`,
            )
            registerBackendProject()
            return
          }
          console.debug(
            `[project-open] layout open directory=${directory} root=${root} domain=${server.domain} list=${server.projects.list().length}`,
          )
          server.projects.open(root)
          registerBackendProject()
        },
        close(directory: string) {
          console.debug(`[project-close] layout directory=${directory}`)
          server.projects.close(directory)
        },
        expand(directory: string) {
          server.projects.expand(directory)
        },
        collapse(directory: string) {
          server.projects.collapse(directory)
        },
        move(directory: string, target: string) {
          // Keep this API target-based. Callers work with the rail's filtered
          // project list, while the server store may still include hidden
          // extra-agent entries that should not shift visible drop positions.
          server.projects.move(directory, target)
        },
      },
      sidebar: {
        reveal: sidebarReveal,
        revealSession(directory: string, sessionID: string) {
          setSidebarReveal({ directory, sessionID })
        },
        clearReveal() {
          setSidebarReveal(undefined)
        },
        project: sidebarProject,
        setProject(directory: string | undefined) {
          setSidebarProject(directory)
        },
        opened: createMemo(() => store.sidebar.opened),
        open() {
          setStore("sidebar", "opened", true)
        },
        close() {
          setStore("sidebar", "opened", false)
        },
        toggle() {
          setStore("sidebar", "opened", (x) => !x)
        },
        width: createMemo(() => store.sidebar.width),
        resize(width: number) {
          setStore("sidebar", "width", width)
        },
        workspaces(directory: string) {
          return () => store.sidebar.workspaces[directory] ?? store.sidebar.workspacesDefault ?? false
        },
        setWorkspaces(directory: string, value: boolean) {
          setStore("sidebar", "workspaces", directory, value)
        },
        toggleWorkspaces(directory: string) {
          const current = store.sidebar.workspaces[directory] ?? store.sidebar.workspacesDefault ?? false
          setStore("sidebar", "workspaces", directory, !current)
        },
      },
      terminal: {
        height: createMemo(() => store.terminal.height),
        resize(height: number) {
          setStore("terminal", "height", height)
        },
      },
      browser: {
        height: createMemo(() => store.browser?.height ?? DEFAULT_BROWSER_HEIGHT),
        resize(height: number) {
          if (!store.browser) {
            setStore("browser", { height })
            return
          }
          setStore("browser", "height", height)
        },
      },
      browserTabs,
      rightPanel: {
        active: createMemo(() => store.rightPanel.active),
        wide: () => rightPanelSize().wide,
        opened: () => rightPanelSize().opened,
        width: () => rightPanelSize().width,
        sessionWidth: () => rightPanelSize().sessionWidth,
        select: setRightPanel,
        toggle(panel: Exclude<RightPanel, "none">) {
          setRightPanel(toggleRightPanel(store.rightPanel.active, panel))
        },
      },
      review: {
        diffStyle: createMemo(() => store.review?.diffStyle ?? "split"),
        setDiffStyle(diffStyle: ReviewDiffStyle) {
          if (!store.review) {
            setStore("review", { diffStyle })
            return
          }
          setStore("review", "diffStyle", diffStyle)
        },
      },
      fileTree: {
        opened: createMemo(() => store.fileTree?.opened ?? true),
        width: createMemo(() => store.fileTree?.width ?? DEFAULT_PANEL_WIDTH),
        tab: createMemo(() => store.fileTree?.tab ?? "changes"),
        setTab(tab: "changes" | "all") {
          if (!store.fileTree) {
            setStore("fileTree", { opened: true, width: DEFAULT_PANEL_WIDTH, tab })
            return
          }
          setStore("fileTree", "tab", tab)
        },
        open() {
          if (!store.fileTree) {
            setStore("fileTree", { opened: true, width: DEFAULT_PANEL_WIDTH, tab: "changes" })
            return
          }
          setStore("fileTree", "opened", true)
        },
        close() {
          if (!store.fileTree) {
            setStore("fileTree", { opened: false, width: DEFAULT_PANEL_WIDTH, tab: "changes" })
            return
          }
          setStore("fileTree", "opened", false)
        },
        toggle() {
          if (!store.fileTree) {
            setStore("fileTree", { opened: true, width: DEFAULT_PANEL_WIDTH, tab: "changes" })
            return
          }
          setStore("fileTree", "opened", (x) => !x)
        },
        resize(width: number) {
          if (!store.fileTree) {
            setStore("fileTree", { opened: true, width, tab: "changes" })
            return
          }
          setStore("fileTree", "width", width)
        },
      },
      filePreview: {
        wrap: createMemo(() => store.filePreview?.wrap ?? true),
        setWrap(value: boolean) {
          if (!store.filePreview) setStore("filePreview", { wrap: value })
          else setStore("filePreview", "wrap", value)
          console.debug(`[file-preview] wrap=${value}`)
        },
        fontSize: createMemo(() => store.filePreview?.fontSize ?? FILE_EDITOR_FONT_SIZE.default),
        setFontSize(value: number) {
          const next = Math.min(FILE_EDITOR_FONT_SIZE.max, Math.max(FILE_EDITOR_FONT_SIZE.min, value))
          if (!store.filePreview) setStore("filePreview", { wrap: true, fontSize: next })
          else setStore("filePreview", "fontSize", next)
          console.debug(`[file-preview] editor font-size=${next}`)
        },
        lineHeight: createMemo(() => store.filePreview?.lineHeight ?? FILE_EDITOR_LINE_HEIGHT.default),
        setLineHeight(value: number) {
          const next = Math.min(FILE_EDITOR_LINE_HEIGHT.max, Math.max(FILE_EDITOR_LINE_HEIGHT.min, value))
          const rounded = Math.round(next * 100) / 100
          if (!store.filePreview) setStore("filePreview", { wrap: true, lineHeight: rounded })
          else setStore("filePreview", "lineHeight", rounded)
          console.debug(`[file-preview] editor line-height=${rounded}`)
        },
      },
      session: {
        width: createMemo(() => store.session?.width ?? DEFAULT_SESSION_WIDTH),
        resize(width: number) {
          if (!store.session) {
            setStore("session", { width })
            return
          }
          setStore("session", "width", width)
        },
      },
      mobileSidebar: {
        opened: createMemo(() => store.mobileSidebar?.opened ?? false),
        show() {
          setStore("mobileSidebar", "opened", true)
        },
        hide() {
          setStore("mobileSidebar", "opened", false)
        },
        toggle() {
          setStore("mobileSidebar", "opened", (x) => !x)
        },
      },
      pendingMessage: {
        set(sessionKey: string, messageID: string) {
          const at = Date.now()
          touch(sessionKey)
          const current = store.sessionView[sessionKey]
          if (!current) {
            setStore("sessionView", sessionKey, {
              scroll: {},
              pendingMessage: messageID,
              pendingMessageAt: at,
            })
            prune(usage.active ?? sessionKey)
            return
          }

          setStore(
            "sessionView",
            sessionKey,
            produce((draft) => {
              draft.pendingMessage = messageID
              draft.pendingMessageAt = at
            }),
          )
        },
        consume(sessionKey: string) {
          const current = store.sessionView[sessionKey]
          const message = current?.pendingMessage
          const at = current?.pendingMessageAt
          if (!message || !at) return

          setStore(
            "sessionView",
            sessionKey,
            produce((draft) => {
              delete draft.pendingMessage
              delete draft.pendingMessageAt
            }),
          )

          if (Date.now() - at > PENDING_MESSAGE_TTL_MS) return
          return message
        },
      },
      view(sessionKey: string | Accessor<string>) {
        const key = createSessionKeyReader(sessionKey, ensureKey)
        const s = createMemo(() => store.sessionView[key()] ?? { scroll: {} })
        const terminalOpened = createMemo(() => store.terminal?.opened ?? false)
        const browserOpened = createMemo(() => store.rightPanel.active === "browser")
        const reviewPanelOpened = createMemo(() => store.rightPanel.active === "review")
        const filePreviewOpened = createMemo(() => store.rightPanel.active === "filePreview")

        function setTerminalOpened(next: boolean) {
          const current = store.terminal
          if (!current) {
            setStore("terminal", { height: DEFAULT_TERMINAL_HEIGHT, opened: next })
            return
          }

          const value = current.opened ?? false
          if (value === next) return
          setStore("terminal", "opened", next)
        }

        const setPanelOpened = (panel: Exclude<RightPanel, "none">, next: boolean) => {
          if (next) setRightPanel(panel)
          else if (store.rightPanel.active === panel) setRightPanel("none")
        }
        const setBrowserOpened = (next: boolean) => setPanelOpened("browser", next)
        const setReviewPanelOpened = (next: boolean) => setPanelOpened("review", next)
        const setFilePreviewOpened = (next: boolean) => setPanelOpened("filePreview", next)

        return {
          scroll(tab: string) {
            return scroll.scroll(key(), tab)
          },
          setScroll(tab: string, pos: SessionScroll) {
            scroll.setScroll(key(), tab, pos)
          },
          terminal: {
            opened: terminalOpened,
            open() {
              setTerminalOpened(true)
            },
            close() {
              setTerminalOpened(false)
            },
            toggle() {
              setTerminalOpened(!terminalOpened())
            },
          },
          browser: {
            opened: browserOpened,
            open() {
              setBrowserOpened(true)
            },
            close() {
              setBrowserOpened(false)
            },
            toggle() {
              setBrowserOpened(!browserOpened())
            },
          },
          reviewPanel: {
            opened: reviewPanelOpened,
            open() {
              setReviewPanelOpened(true)
            },
            close() {
              setReviewPanelOpened(false)
            },
            toggle() {
              setReviewPanelOpened(!reviewPanelOpened())
            },
          },
          filePreview: {
            opened: filePreviewOpened,
            open() {
              setFilePreviewOpened(true)
            },
            close() {
              setFilePreviewOpened(false)
            },
            toggle() {
              setFilePreviewOpened(!filePreviewOpened())
            },
          },
          review: {
            open: createMemo(() => s().reviewOpen ?? []),
            setOpen(open: string[]) {
              const session = key()
              const next = Array.from(new Set(open))
              const current = store.sessionView[session]
              if (!current) {
                setStore("sessionView", session, {
                  scroll: {},
                  reviewOpen: next,
                })
                return
              }

              if (same(current.reviewOpen, next)) return
              setStore("sessionView", session, "reviewOpen", next)
            },
            openPath(path: string) {
              const session = key()
              const current = store.sessionView[session]
              if (!current) {
                setStore("sessionView", session, {
                  scroll: {},
                  reviewOpen: [path],
                })
                return
              }

              if (!current.reviewOpen) {
                setStore("sessionView", session, "reviewOpen", [path])
                return
              }

              if (current.reviewOpen.includes(path)) return
              setStore("sessionView", session, "reviewOpen", current.reviewOpen.length, path)
            },
            closePath(path: string) {
              const session = key()
              const current = store.sessionView[session]?.reviewOpen
              if (!current) return

              const index = current.indexOf(path)
              if (index === -1) return
              setStore(
                "sessionView",
                session,
                "reviewOpen",
                produce((draft) => {
                  if (!draft) return
                  draft.splice(index, 1)
                }),
              )
            },
            togglePath(path: string) {
              const session = key()
              const current = store.sessionView[session]?.reviewOpen
              if (!current || !current.includes(path)) {
                this.openPath(path)
                return
              }

              this.closePath(path)
            },
          },
        }
      },
      tabs(sessionKey: string | Accessor<string>) {
        const key = createSessionKeyReader(sessionKey, ensureKey)
        const path = createMemo(() => sessionPath(key(), pathContext))
        const tabs = createMemo(() => store.sessionTabs[key()] ?? { all: [] })
        const normalize = (tab: string) => normalizeSessionTab(path(), tab)
        const normalizeAll = (all: string[]) => normalizeSessionTabList(path(), all)
        return {
          tabs,
          active: createMemo(() => tabs().active),
          all: createMemo(() => tabs().all.filter((tab) => tab !== "review")),
          setActive(tab: string | undefined) {
            const session = key()
            const next = tab ? normalize(tab) : tab
            if (!store.sessionTabs[session]) {
              setStore("sessionTabs", session, { all: [], active: next })
            } else {
              setStore("sessionTabs", session, "active", next)
            }
          },
          setAll(all: string[]) {
            const session = key()
            const next = normalizeAll(all).filter((tab) => tab !== "review")
            const current = store.sessionTabs[session]
            if (!current) {
              setStore("sessionTabs", session, { all: next, active: undefined })
              return
            }
            // Replacing the list is a close for entries that disappear;
            // extension panel state is keyed by tab value and goes with them.
            for (const tab of current.all) {
              if (!next.includes(tab) && isExtensionPanelTab(tab)) evictExtensionPanelTab(tab)
            }
            setStore("sessionTabs", session, "all", next)
          },
          async open(tab: string) {
            const session = key()
            const next = nextSessionTabsForOpen(store.sessionTabs[session], normalize(tab))
            setStore("sessionTabs", session, next)
          },
          close(tab: string) {
            const session = key()
            const current = store.sessionTabs[session]
            if (!current) return

            // File viewer save bridge (P2): a file tab whose extension viewer
            // holds unsaved edits is not closed until they are saved; closing
            // a clean tab disposes its viewer save state.
            // The save handlers live in the registry even while the tab
            // content is unmounted, so the toast action can run them.
            if (fileViewerTabCloseGuard(tab, session) === "block") {
              console.debug(`[file-preview] close blocked session=${session} tab=${tab} reason=unsaved`)
              showToast({
                variant: "default",
                title: language.t("common.unsavedChanges"),
                actions: [
                  {
                    label: language.t("common.save"),
                    onClick: () => {
                      void saveFileViewerTab(fileViewerTabKey(session, tab)).catch((error: unknown) => {
                        const message = error instanceof Error ? error.message : String(error)
                        console.warn(`[file-preview] save failed session=${session} tab=${tab} error=${message}`)
                        showToast({ variant: "error", title: language.t("common.requestFailed"), description: message })
                      })
                    },
                  },
                ],
              })
              return
            }

            if (tab === "review") {
              if (current.active !== tab) return
              setStore("sessionTabs", session, "active", current.all[0])
              return
            }

            const closingFile = isSessionFileTab(tab)
            const all = current.all.filter((x) => x !== tab)
            if (current.active !== tab) {
              setStore("sessionTabs", session, "all", all)
            } else {
              const index = current.all.findIndex((f) => f === tab)
              const next = current.all[index - 1] ?? current.all[index + 1] ?? all[0]
              batch(() => {
                setStore("sessionTabs", session, "all", all)
                setStore("sessionTabs", session, "active", next)
              })
            }

            // Extension panel state is module-level and keyed by the tab
            // value; a closed tab must not leak it into a later reopen.
            if (current.all.includes(tab) && isExtensionPanelTab(tab)) evictExtensionPanelTab(tab)

            if (!closingFile) {
              console.debug(`[file-preview] close skip collapse session=${session} tab=${tab} reason=not-file-tab`)
              return
            }
            if (!shouldAutoCollapseFilePreview(all)) {
              console.debug(
                `[file-preview] close keep open session=${session} tab=${tab} remaining=${all.filter(isSessionFileTab).length}`,
              )
              return
            }
            if (store.rightPanel.active !== "filePreview") {
              console.debug(`[file-preview] close skip collapse session=${session} tab=${tab} reason=already-closed`)
              return
            }

            console.debug(`[file-preview] auto-collapse session=${session} reason=last-file-closed tab=${tab}`)
            setRightPanel("none")
          },
          move(tab: string, to: number) {
            const session = key()
            const current = store.sessionTabs[session]
            if (!current) return
            const index = current.all.findIndex((f) => f === tab)
            if (index === -1) return
            setStore(
              "sessionTabs",
              session,
              "all",
              produce((opened) => {
                opened.splice(to, 0, opened.splice(index, 1)[0])
              }),
            )
          },
        }
      },
    }
  },
})
