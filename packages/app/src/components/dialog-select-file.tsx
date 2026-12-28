import { useDialog } from "@opencode-ai/ui/context/dialog"
import { Dialog } from "@opencode-ai/ui/dialog"
import { FileIcon } from "@opencode-ai/ui/file-icon"
import { Icon } from "@opencode-ai/ui/icon"
import { Keybind } from "@opencode-ai/ui/keybind"
import { List } from "@opencode-ai/ui/list"
import { Progress } from "@opencode-ai/ui/progress"
import { TextField } from "@opencode-ai/ui/text-field"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { getDirectory, getFilename } from "@opencode-ai/core/util/path"
import { useNavigate } from "@solidjs/router"
import { createEffect, createMemo, createSignal, For, Match, onCleanup, Show, Switch, type JSX } from "solid-js"
import { formatKeybind, useCommand, type CommandOption } from "@/context/command"
import { CHANNEL_LABELS, ChannelIcon } from "@/components/session-channel-picker"
import { useGlobalSDK } from "@/context/global-sdk"
import { useGlobalSync } from "@/context/global-sync"
import { useLayout } from "@/context/layout"
import { projectOwner } from "@/pages/layout/helpers"
import { useFile } from "@/context/file"
import { useLanguage } from "@/context/language"
import { useSessionLayout } from "@/pages/session/session-layout"
import { createSessionTabs } from "@/pages/session/helpers"
import { decode64 } from "@/utils/base64"
import {
  QUICK_ASSISTANT_NOTIFICATION_EVENT,
  setPendingSearchJump,
  type AssistantNotificationTarget,
} from "@/utils/notification-click"
import { getRelativeTime } from "@/utils/time"
import { COMMON_COMMAND_IDS, ENTRY_LIMIT, pickCommandOptions } from "./dialog-select-file-utils"

type EntryType = "command" | "file" | "session" | "content"

type EntryMatch = {
  messageID: string
  partID: string
  snippet: string
  time: number
  role?: string
}

type Entry = {
  id: string
  type: EntryType
  title: string
  description?: string
  snippet?: string
  project?: string
  keywords?: string
  keybind?: string
  category: string
  option?: CommandOption
  path?: string
  directory?: string
  sessionID?: string
  messageID?: string
  partID?: string
  searchQuery?: string
  archived?: number
  updated?: number
  created?: number
  role?: string
  hits?: number
  matchSource?: "title" | "content"
  channelKind?: string
  channelAdvisor?: string
  matches?: EntryMatch[]
}

type DialogSelectFileMode = "all" | "files" | "commands"

const openSessionTarget = (
  navigate: (href: string) => void,
  directory: string,
  sessionID: string,
  messageID?: string,
  partID?: string,
  searchQuery?: string,
) => {
  const targetMessage = messageID?.trim() || undefined
  const targetPart = partID?.trim() || undefined
  const targetQuery = searchQuery?.trim() || undefined
  const event = new CustomEvent<AssistantNotificationTarget>(QUICK_ASSISTANT_NOTIFICATION_EVENT, {
    detail: {
      directory,
      session: sessionID,
      ...(targetMessage ? { message: targetMessage } : {}),
      ...(targetQuery ? { query: targetQuery } : {}),
    },
    cancelable: true,
  })
  window.dispatchEvent(event)
  console.debug(
    `[dialog-content-search] open session=${sessionID} message=${targetMessage ?? "none"} part=${targetPart ?? "none"} query=${targetQuery ?? "none"} target=${event.defaultPrevented ? "quick-assistant" : "page"}`,
  )
  if (event.defaultPrevented) return
  if (targetQuery && (targetPart || targetMessage)) {
    setPendingSearchJump({
      sessionID,
      messageID: targetMessage,
      partID: targetPart,
      query: targetQuery,
      createdAt: Date.now(),
    })
  }
  const hash = targetMessage ? `#message-${encodeURIComponent(targetMessage)}` : ""
  navigate(`/${base64Encode(directory)}/session/${sessionID}${hash}`)
}

const uniqueEntries = (items: Entry[]) => {
  const seen = new Set<string>()
  const out: Entry[] = []
  for (const item of items) {
    if (seen.has(item.id)) continue
    seen.add(item.id)
    out.push(item)
  }
  return out
}

// FTS returns <mark>…</mark> around matches. Only those tags are interpreted;
// remaining text is rendered as plain text to avoid HTML injection.
const renderSnippet = (snippet: string) => {
  const parts = snippet.split(/(<\/?mark>)/)
  const nodes: JSX.Element[] = []
  let highlight = false
  for (const part of parts) {
    if (part === "<mark>") {
      highlight = true
      continue
    }
    if (part === "</mark>") {
      highlight = false
      continue
    }
    if (!part) continue
    nodes.push(highlight ? <span class="rounded-sm bg-surface-info-base text-text-strong px-0.5">{part}</span> : part)
  }
  return nodes
}

const createCommandEntry = (option: CommandOption, category: string): Entry => ({
  id: "command:" + option.id,
  type: "command",
  title: option.title,
  description: option.description,
  keywords: option.keywords,
  keybind: option.keybind,
  category,
  option,
})

const createFileEntry = (path: string, category: string): Entry => ({
  id: "file:" + path,
  type: "file",
  title: path,
  category,
  path,
})

const createSessionEntry = (
  input: {
    directory: string
    id: string
    title: string
    description: string
    archived?: number
    updated?: number
    channelKind?: string
    channelAdvisor?: string
  },
  category: string,
): Entry => ({
  id: `session:${input.directory}:${input.id}`,
  type: "session",
  title: input.title,
  description: input.description,
  category,
  directory: input.directory,
  sessionID: input.id,
  archived: input.archived,
  updated: input.updated,
  channelKind: input.channelKind,
  channelAdvisor: input.channelAdvisor,
})

function createCommandEntries(props: {
  filesOnly: () => boolean
  commandsOnly: () => boolean
  defaultCommandIds?: () => readonly string[]
  command: ReturnType<typeof useCommand>
  language: ReturnType<typeof useLanguage>
}) {
  const allowed = createMemo(() => {
    if (props.filesOnly()) return []
    return props.command.options.filter(
      (option) =>
        !option.disabled &&
        !option.id.startsWith("suggested.") &&
        option.id !== "file.open" &&
        option.id !== "command.palette",
    )
  })

  const list = createMemo(() => {
    const category = props.language.t("palette.group.commands")
    return allowed().map((option) => createCommandEntry(option, category))
  })

  const picks = createMemo(() => {
    const all = allowed()
    const ids = props.defaultCommandIds?.() ?? COMMON_COMMAND_IDS
    const category = props.language.t("palette.group.commands")
    return pickCommandOptions(all, ids).map((option) => createCommandEntry(option, category))
  })

  return { allowed, list, picks }
}

function createFileEntries(props: {
  file: ReturnType<typeof useFile>
  tabs: () => ReturnType<ReturnType<typeof useLayout>["tabs"]>
  language: ReturnType<typeof useLanguage>
}) {
  const tabState = createSessionTabs({
    tabs: props.tabs,
    pathFromTab: props.file.pathFromTab,
    normalizeTab: (tab) => (tab.startsWith("file://") ? props.file.tab(tab) : tab),
  })
  const recent = createMemo(() => {
    const all = tabState.openedTabs()
    const active = tabState.activeFileTab()
    const order = active ? [active, ...all.filter((item) => item !== active)] : all
    const seen = new Set<string>()
    const category = props.language.t("palette.group.files")
    const items: Entry[] = []

    for (const item of order) {
      const path = props.file.pathFromTab(item)
      if (!path) continue
      if (seen.has(path)) continue
      seen.add(path)
      items.push(createFileEntry(path, category))
    }

    return items.slice(0, ENTRY_LIMIT)
  })

  const root = createMemo(() => {
    const category = props.language.t("palette.group.files")
    const nodes = props.file.tree.children("")
    const paths = nodes
      .filter((node) => node.type === "file")
      .map((node) => node.path)
      .sort((a, b) => a.localeCompare(b))
    return paths.slice(0, ENTRY_LIMIT).map((path) => createFileEntry(path, category))
  })

  return { recent, root }
}

function createSessionEntries(props: {
  workspaces: () => string[]
  label: (directory: string) => string
  globalSDK: ReturnType<typeof useGlobalSDK>
  language: ReturnType<typeof useLanguage>
}) {
  const state: {
    token: number
    inflight: Promise<Entry[]> | undefined
    cached: Entry[] | undefined
  } = {
    token: 0,
    inflight: undefined,
    cached: undefined,
  }

  const sessions = (text: string) => {
    const query = text.trim()
    if (!query) {
      state.token += 1
      state.inflight = undefined
      state.cached = undefined
      return [] as Entry[]
    }

    if (state.cached) return state.cached
    if (state.inflight) return state.inflight

    const current = state.token
    const dirs = props.workspaces()
    if (dirs.length === 0) return [] as Entry[]

    state.inflight = Promise.all(
      dirs.map((directory) => {
        const description = props.label(directory)
        return props.globalSDK.client.session
          .list({ directory, roots: true })
          .then((x) =>
            (x.data ?? [])
              .filter((s) => !!s?.id)
              .map((s) => ({
                id: s.id,
                title: s.title ?? props.language.t("command.session.new"),
                description,
                directory,
                archived: s.time?.archived,
                updated: s.time?.updated,
                channelKind: s.channel?.kind,
                channelAdvisor: s.channel?.advisor,
              })),
          )
          .catch(
            () =>
              [] as {
                id: string
                title: string
                description: string
                directory: string
                archived?: number
                updated?: number
                channelKind?: string
                channelAdvisor?: string
              }[],
          )
      }),
    )
      .then((results) => {
        if (state.token !== current) return [] as Entry[]
        const seen = new Set<string>()
        const category = props.language.t("command.category.session")
        const next = results
          .flat()
          .filter((item) => {
            const key = `${item.directory}:${item.id}`
            if (seen.has(key)) return false
            seen.add(key)
            return true
          })
          .map((item) => createSessionEntry(item, category))
        state.cached = next
        return next
      })
      .catch(() => [] as Entry[])
      .finally(() => {
        state.inflight = undefined
      })

    return state.inflight
  }

  return { sessions }
}

type ContentSearchSort = "relevance" | "recent" | "created"
type ContentSearchScope = "all" | "opened" | "current"

function createContentSearchEntries(props: {
  globalSDK: ReturnType<typeof useGlobalSDK>
  language: ReturnType<typeof useLanguage>
  pageSize?: number
}) {
  const pageSize = props.pageSize ?? 20
  const [results, setResults] = createSignal<Entry[]>([])
  const [loading, setLoading] = createSignal(false)
  const [loadingMore, setLoadingMore] = createSignal(false)
  const [error, setError] = createSignal<string>()
  const [sort, setSort] = createSignal<ContentSearchSort>("relevance")
  const [directories, setDirectories] = createSignal<readonly string[] | undefined>()
  const [total, setTotal] = createSignal<number>()
  const [nextOffset, setNextOffset] = createSignal<number>()
  const [index, setIndex] = createSignal<{
    enabled: boolean
    state: "disabled" | "running" | "paused" | "complete"
    indexed: number
    total: number
    complete: boolean
    known: boolean
  }>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let pollTimer: ReturnType<typeof setTimeout> | undefined
  let disposed = false
  let token = 0
  let lastQuery = ""

  const setStatus = (value: typeof index extends () => infer Value ? Value : never) => setIndex(value)

  const refreshIndex = () =>
    props.globalSDK.client.experimental.session.contentSearchStatus({}).then((response) => {
      const value = response.data
      if (!value) return
      setStatus({
        indexed: Number.isFinite(Number(value.indexed)) ? Number(value.indexed) : 0,
        total: Number.isFinite(Number(value.total)) ? Number(value.total) : 0,
        enabled: value.enabled,
        state: value.state,
        complete: value.complete,
        known: value.known,
      })
    })

  const pollIndex = () => {
    void refreshIndex()
      .catch(() => undefined)
      .finally(() => {
        if (disposed) return
        pollTimer = setTimeout(pollIndex, index()?.state === "running" ? 1_000 : 10_000)
      })
  }

  const mapItems = (
    query: string,
    data:
      | {
          results?: Array<{
            sessionID: string
            messageID: string
            partID: string
            projectID: string
            directory: string
            sessionTitle: string
            snippet: string
            time: number | string
            created?: number | string
            role?: string
            hits?: number
            matchSource?: "title" | "content"
            channelKind?: string
            channelAdvisor?: string
            matches?: Array<{
              messageID: string
              partID: string
              snippet: string
              time: number | string
              role?: string
            }>
          }>
          index?: { complete?: boolean }
        }
      | undefined,
  ): Entry[] =>
    (data?.results ?? []).map((item) => {
      const directory = item.directory
      const project = directory ? getFilename(directory) || directory : ""
      return {
        id: `content:${item.directory}:${item.sessionID}:${item.partID || "title"}`,
        type: "content" as const,
        title: item.sessionTitle || props.language.t("command.session.new"),
        project,
        snippet: item.snippet,
        description: item.snippet,
        category: data?.index?.complete ? "Content matches" : "Content matches (indexing)",
        directory: item.directory,
        sessionID: item.sessionID,
        messageID: item.messageID || undefined,
        partID: item.partID || undefined,
        searchQuery: query,
        updated: typeof item.time === "number" ? item.time : undefined,
        created: typeof item.created === "number" ? item.created : undefined,
        role: item.role,
        hits: typeof item.hits === "number" ? item.hits : undefined,
        matchSource: item.matchSource,
        channelKind: item.channelKind,
        channelAdvisor: item.channelAdvisor,
        matches: item.matches?.map((match) => ({
          messageID: match.messageID,
          partID: match.partID,
          snippet: match.snippet,
          time: typeof match.time === "number" ? match.time : 0,
          role: match.role,
        })),
      }
    })

  const updateIndexStatus = (
    data:
      | {
          index?: {
            indexed: number | string
            total: number | string
            enabled: boolean
            state: "disabled" | "running" | "paused" | "complete"
            complete: boolean
            known: boolean
          }
        }
      | undefined,
  ) => {
    setStatus(
      data?.index
        ? {
            indexed: Number.isFinite(Number(data.index.indexed)) ? Number(data.index.indexed) : 0,
            total: Number.isFinite(Number(data.index.total)) ? Number(data.index.total) : 0,
            enabled: data.index.enabled,
            state: data.index.state,
            complete: data.index.complete,
            known: data.index.known,
          }
        : undefined,
    )
  }

  const buildDirectoryParams = (dirs: readonly string[] | undefined) => {
    if (dirs === undefined) return {}
    if (dirs.length === 1) return { directory: dirs[0] }
    return { directories: JSON.stringify(dirs) }
  }

  const search = (
    text: string,
    options?: { sort?: ContentSearchSort; directories?: readonly string[] | undefined; immediate?: boolean },
  ) => {
    const query = text.trim()
    const currentSort = options?.sort ?? sort()
    const currentDirs = options && "directories" in options ? options.directories : directories()
    lastQuery = query
    token += 1
    const current = token
    if (timer) clearTimeout(timer)
    if (!query) {
      setResults([])
      setTotal(undefined)
      setNextOffset(undefined)
      setLoading(false)
      setLoadingMore(false)
      setError()
      return Promise.resolve([] as Entry[])
    }
    setLoading(true)
    setLoadingMore(false)
    setError()
    const delay = options?.immediate ? 0 : 180
    return new Promise<Entry[]>((resolve) => {
      timer = setTimeout(() => {
        void props.globalSDK.client.experimental.session
          .contentSearch({
            q: query,
            ...buildDirectoryParams(currentDirs),
            limit: String(pageSize),
            offset: "0",
            sort: currentSort,
          })
          .then((response) => {
            if (current !== token) return resolve([])
            const data = response.data
            updateIndexStatus(data)
            const next = mapItems(query, data)
            setResults(next)
            setTotal(typeof data?.total === "number" ? data.total : next.length)
            setNextOffset(typeof data?.nextOffset === "number" ? data.nextOffset : undefined)
            resolve(next)
          })
          .catch(() => {
            if (current === token) setError("Unable to search session content")
            resolve([])
          })
          .finally(() => {
            if (current === token) setLoading(false)
          })
      }, delay)
    })
  }

  const loadMore = () => {
    const offset = nextOffset()
    if (!lastQuery || offset === undefined || loading() || loadingMore()) return Promise.resolve([] as Entry[])
    const current = token
    const currentSort = sort()
    const currentDirs = directories()
    const query = lastQuery
    setLoadingMore(true)
    return props.globalSDK.client.experimental.session
      .contentSearch({
        q: query,
        ...buildDirectoryParams(currentDirs),
        limit: String(pageSize),
        offset: String(offset),
        sort: currentSort,
      })
      .then((response) => {
        if (current !== token) return [] as Entry[]
        const data = response.data
        updateIndexStatus(data)
        const more = mapItems(query, data)
        const seen = new Set(results().map((item) => item.id))
        const deduped = more.filter((item) => !seen.has(item.id))
        if (deduped.length > 0) setResults((prev) => [...prev, ...deduped])
        if (typeof data?.total === "number") setTotal(data.total)
        setNextOffset(typeof data?.nextOffset === "number" ? data.nextOffset : undefined)
        return deduped
      })
      .catch(() => [] as Entry[])
      .finally(() => {
        if (current === token) setLoadingMore(false)
      })
  }

  pollIndex()
  onCleanup(() => {
    disposed = true
    if (timer) clearTimeout(timer)
    if (pollTimer) clearTimeout(pollTimer)
  })
  return {
    results,
    loading,
    loadingMore,
    error,
    index,
    total,
    hasMore: () => nextOffset() !== undefined,
    sort,
    setSort,
    directories,
    setDirectories,
    search,
    loadMore,
  }
}

export function DialogSelectFile(props: {
  mode?: DialogSelectFileMode
  onOpenFile?: (path: string) => void
  defaultCommandIds?: readonly string[]
}) {
  if (props.mode === "commands") return <DialogCommandPalette defaultCommandIds={props.defaultCommandIds} />
  return <DialogSelectFileWithSessionContext mode={props.mode} onOpenFile={props.onOpenFile} />
}

function DialogCommandPalette(props: { defaultCommandIds?: readonly string[] }) {
  const command = useCommand()
  const language = useLanguage()
  const dialog = useDialog()
  const filesOnly = () => false
  const commandsOnly = () => true
  const commandEntries = createCommandEntries({
    filesOnly,
    commandsOnly,
    defaultCommandIds: () => props.defaultCommandIds ?? COMMON_COMMAND_IDS,
    command,
    language,
  })
  const state = { cleanup: undefined as (() => void) | void, committed: false }
  const [grouped, setGrouped] = createSignal(false)

  console.debug("[command-palette] dialog mount mode=commands")

  const items = (text: string) => {
    const query = text.trim()
    setGrouped(query.length > 0)
    const next = query ? commandEntries.list() : commandEntries.picks()
    if (!query) console.debug(`[command-palette] default ids=${next.map((item) => item.option?.id).join(",")}`)
    return next
  }

  const handleMove = (item: Entry | undefined) => {
    state.cleanup?.()
    if (!item || item.type !== "command") return
    state.cleanup = item.option?.onHighlight?.()
  }

  const handleSelect = (item: Entry | undefined) => {
    if (!item || item.type !== "command") return
    state.committed = true
    state.cleanup = undefined
    dialog.close()
    item.option?.onSelect?.("palette")
  }

  onCleanup(() => {
    if (state.committed) return
    state.cleanup?.()
  })

  return (
    <Dialog size="large" class="pt-4 !min-h-[520px] !max-h-[600px]" transition>
      <List
        search={{
          placeholder: language.t("palette.search.commands"),
          autofocus: true,
          hideIcon: true,
        }}
        emptyMessage={language.t("palette.empty")}
        loadingMessage={language.t("common.loading")}
        items={items}
        key={(item) => item.id}
        filterKeys={["title", "description", "category", "keywords"]}
        groupBy={grouped() ? (item) => item.category : () => ""}
        onMove={handleMove}
        onSelect={handleSelect}
      >
        {(item) => (
          <div class="w-full flex items-center justify-between gap-4">
            <div class="flex items-center gap-2 min-w-0">
              <span class="text-14-regular text-text-strong whitespace-nowrap">{item.title}</span>
              <Show when={item.description}>
                <span class="text-14-regular text-text-weak truncate">{item.description}</span>
              </Show>
            </div>
            <Show when={item.keybind}>
              <Keybind class="rounded-[4px]">{formatKeybind(item.keybind ?? "", language.t)}</Keybind>
            </Show>
          </div>
        )}
      </List>
    </Dialog>
  )
}

function DialogSelectFileWithSessionContext(props: {
  mode?: Exclude<DialogSelectFileMode, "commands">
  onOpenFile?: (path: string) => void
}) {
  const command = useCommand()
  const language = useLanguage()
  const layout = useLayout()
  const file = useFile()
  const dialog = useDialog()
  const navigate = useNavigate()
  const globalSDK = useGlobalSDK()
  const globalSync = useGlobalSync()
  const { params, tabs, view } = useSessionLayout()
  const filesOnly = () => props.mode === "files"
  if (filesOnly()) {
    const releaseDemand = file.tree.acquireDemand("picker")
    onCleanup(releaseDemand)
  }
  const state = { cleanup: undefined as (() => void) | void, committed: false }
  const [grouped, setGrouped] = createSignal(false)
  const commandEntries = createCommandEntries({ filesOnly, commandsOnly: () => false, command, language })
  const fileEntries = createFileEntries({ file, tabs, language })

  const projectDirectory = createMemo(() => decode64(params.dir) ?? "")
  const project = createMemo(() => {
    const directory = projectDirectory()
    if (!directory) return undefined
    return projectOwner(directory, layout.projects.list())?.project
  })
  const workspaces = createMemo(() => {
    const directory = projectDirectory()
    const current = project()
    if (!current) return directory ? [directory] : []

    const dirs = [current.worktree, ...(current.sandboxes ?? [])]
    if (directory && !dirs.includes(directory)) return [...dirs, directory]
    return dirs
  })
  const homedir = createMemo(() => globalSync.data.path.home)
  const label = (directory: string) => {
    const current = project()
    const kind =
      current && directory === current.worktree
        ? language.t("workspace.type.local")
        : language.t("workspace.type.sandbox")
    const [store] = globalSync.child(directory, { bootstrap: false })
    const home = homedir()
    const path = home ? directory.replace(home, "~") : directory
    const name = store.vcs?.branch ?? getFilename(directory)
    return `${kind} : ${name || path}`
  }

  const { sessions } = createSessionEntries({ workspaces, label, globalSDK, language })
  const contentSearch = createContentSearchEntries({ globalSDK, language })

  const items = async (text: string) => {
    const query = text.trim()
    setGrouped(query.length > 0)

    if (!query && filesOnly()) {
      const treeState = file.tree.state("")
      const loaded = treeState?.loaded && !treeState.dirty && !treeState.loading
      const dirty = treeState?.dirty === true || treeState?.loading === true
      const pending = loaded ? Promise.resolve() : file.tree.list("")
      const next = uniqueEntries([...fileEntries.recent(), ...fileEntries.root()])

      if (dirty) {
        await pending
        return uniqueEntries([...fileEntries.recent(), ...fileEntries.root()])
      }

      if (loaded || next.length > 0) {
        void pending
        return next
      }

      await pending
      return uniqueEntries([...fileEntries.recent(), ...fileEntries.root()])
    }

    if (!query) return [...commandEntries.picks(), ...fileEntries.recent()]

    if (filesOnly()) {
      const files = await file.searchFiles(query)
      const category = language.t("palette.group.files")
      return files.map((path) => createFileEntry(path, category))
    }

    const [files, nextSessions, content] = await Promise.all([
      file.searchFiles(query),
      Promise.resolve(sessions(query)),
      contentSearch.search(query),
    ])
    const category = language.t("palette.group.files")
    const entries = files.map((path) => createFileEntry(path, category))
    return [...content, ...commandEntries.list(), ...nextSessions, ...entries]
  }

  const handleMove = (item: Entry | undefined) => {
    state.cleanup?.()
    if (!item) return
    if (item.type !== "command") return
    state.cleanup = item.option?.onHighlight?.()
  }

  const open = (path: string) => {
    const value = file.tab(path)
    void tabs().open(value)
    if (!view().filePreview.opened()) view().filePreview.open()
    layout.fileTree.setTab("all")
    props.onOpenFile?.(path)
    tabs().setActive(value)

    requestAnimationFrame(() => {
      void file.preparePreview(path)
    })
  }

  const handleSelect = (item: Entry | undefined) => {
    if (!item) return
    state.committed = true
    state.cleanup = undefined
    dialog.close()

    if (item.type === "command") {
      item.option?.onSelect?.("palette")
      return
    }

    if (item.type === "session" || item.type === "content") {
      if (!item.directory || !item.sessionID) return
      openSessionTarget(navigate, item.directory, item.sessionID, item.messageID, item.partID, item.searchQuery)
      return
    }

    if (!item.path) return
    open(item.path)
  }

  onCleanup(() => {
    if (state.committed) return
    state.cleanup?.()
  })

  return (
    <Dialog size={filesOnly() ? "large" : undefined} class="pt-4 !max-h-[480px]" transition>
      <List
        search={{
          placeholder: filesOnly()
            ? language.t("session.header.searchFiles")
            : language.t("palette.search.placeholder"),
          autofocus: true,
          hideIcon: true,
        }}
        emptyMessage={language.t("palette.empty")}
        loadingMessage={language.t("common.loading")}
        items={items}
        key={(item) => item.id}
        filterKeys={["title", "description", "category", "keywords"]}
        groupBy={grouped() ? (item) => item.category : () => ""}
        onMove={handleMove}
        onSelect={handleSelect}
      >
        {(item) => (
          <Switch
            fallback={
              <div class="w-full flex items-center justify-between gap-4 rounded-md pl-1">
                <div class="flex items-center gap-x-3 grow min-w-0">
                  <FileIcon node={{ path: item.path ?? "", type: "file" }} class="shrink-0 size-4" />
                  <span class="text-14-regular text-text-strong whitespace-nowrap truncate min-w-0">
                    {getFilename(item.path ?? "")}
                  </span>
                </div>
                <Show when={getDirectory(item.path ?? "") !== "/"}>
                  <span class="text-14-regular text-text-weak whitespace-nowrap overflow-hidden overflow-ellipsis truncate shrink min-w-0 max-w-[55%] text-right">
                    {getDirectory(item.path ?? "")}
                  </span>
                </Show>
              </div>
            }
          >
            <Match when={item.type === "command"}>
              <div class="w-full flex items-center justify-between gap-4">
                <div class="flex items-center gap-2 min-w-0">
                  <span class="text-14-regular text-text-strong whitespace-nowrap">{item.title}</span>
                  <Show when={item.description}>
                    <span class="text-14-regular text-text-weak truncate">{item.description}</span>
                  </Show>
                </div>
                <Show when={item.keybind}>
                  <Keybind class="rounded-[4px]">{formatKeybind(item.keybind ?? "", language.t)}</Keybind>
                </Show>
              </div>
            </Match>
            <Match when={item.type === "session" || item.type === "content"}>
              <div class="w-full flex items-center justify-between rounded-md pl-1">
                <div class="flex items-center gap-x-3 grow min-w-0">
                  <Show
                    when={item.channelAdvisor}
                    fallback={<Icon name="bubble-5" size="small" class="shrink-0 text-icon-weak" />}
                  >
                    {(advisor) => (
                      <span
                        data-slot="session-channel"
                        data-channel={advisor()}
                        title={CHANNEL_LABELS[advisor()] ?? advisor()}
                        class="shrink-0 flex items-center text-icon-weak"
                      >
                        <ChannelIcon id={advisor()} class="size-4" />
                      </span>
                    )}
                  </Show>
                  <div class="flex items-center gap-2 min-w-0">
                    <span
                      class="text-14-regular text-text-strong truncate"
                      classList={{ "opacity-70": !!item.archived }}
                    >
                      {item.title}
                    </span>
                    <Show when={item.description}>
                      <span
                        class="text-14-regular text-text-weak truncate"
                        classList={{ "opacity-70": !!item.archived }}
                      >
                        {item.description}
                      </span>
                    </Show>
                  </div>
                </div>
                <Show when={item.updated}>
                  <span class="text-12-regular text-text-weak whitespace-nowrap ml-2">
                    {getRelativeTime(new Date(item.updated!).toISOString(), language.t)}
                  </span>
                </Show>
              </div>
            </Match>
          </Switch>
        )}
      </List>
    </Dialog>
  )
}

export function DialogSessionContentSearch(props?: { directory?: string }) {
  const dialog = useDialog()
  const navigate = useNavigate()
  const globalSDK = useGlobalSDK()
  const layout = useLayout()
  const language = useLanguage()
  const contentSearch = createContentSearchEntries({ globalSDK, language, pageSize: 50 })
  const [query, setQuery] = createSignal("")
  const [active, setActive] = createSignal(0)
  let activeSource: "keyboard" | "pointer" | "reset" = "reset"
  const [scope, setScope] = createSignal<ContentSearchScope>("all")
  const [expanded, setExpanded] = createSignal<Record<string, boolean>>({})
  const currentDirectory = createMemo(() => props?.directory || layout.sidebar.project() || "")
  const currentProjectDirectories = createMemo(() => {
    const dir = currentDirectory()
    if (!dir) return [] as string[]
    const owner = projectOwner(dir, layout.projects.list())?.project
    if (!owner) return [dir]
    const set = new Set<string>([owner.worktree, ...(owner.sandboxes ?? []), dir])
    return Array.from(set).filter(Boolean)
  })
  const openedProjectDirectories = createMemo(() => {
    const set = new Set<string>()
    for (const proj of layout.projects.list()) {
      if (proj.worktree) set.add(proj.worktree)
      for (const sandbox of proj.sandboxes ?? []) {
        if (sandbox) set.add(sandbox)
      }
    }
    return Array.from(set)
  })
  const currentProjectName = createMemo(() => {
    const dir = currentDirectory()
    return dir ? getFilename(dir) || dir : ""
  })
  let viewport: HTMLDivElement | undefined
  const indexProgress = (): JSX.Element | undefined => {
    const index = contentSearch.index()
    if (!index?.enabled || !index.known || index.complete) return
    if (index.total === 0)
      return (
        <div class="flex flex-col gap-1.5 px-3 py-2 text-12-regular text-text-weak">
          <span>Preparing index</span>
          <Progress hideLabel>Preparing index</Progress>
        </div>
      )
    const indexed = Math.min(index.indexed, index.total)
    const percent = Math.floor((indexed / index.total) * 100)
    return (
      <div class="flex flex-col gap-1.5 px-3 py-2 text-12-regular text-text-weak">
        <span>
          {indexed.toLocaleString()} / {index.total.toLocaleString()} messages indexed ({percent}%)
        </span>
        <Progress value={indexed} maxValue={index.total} hideLabel>
          Index progress
        </Progress>
      </div>
    )
  }
  const indexDisabled = () => contentSearch.index()?.enabled === false

  const handleSortChange = (nextSort: ContentSearchSort) => {
    if (contentSearch.sort() === nextSort) return
    contentSearch.setSort(nextSort)
    activeSource = "reset"
    setActive(0)
    setExpanded({})
    if (viewport) viewport.scrollTop = 0
    void contentSearch.search(query(), { sort: nextSort, immediate: true })
  }

  const handleScopeChange = (nextScope: ContentSearchScope) => {
    if (scope() === nextScope) return
    let nextDirs: readonly string[] | undefined
    if (nextScope === "opened") {
      const dirs = openedProjectDirectories()
      if (dirs.length === 0) return
      nextDirs = dirs
    } else if (nextScope === "current") {
      const dirs = currentProjectDirectories()
      if (dirs.length === 0) return
      nextDirs = dirs
    }
    setScope(nextScope)
    contentSearch.setDirectories(nextDirs)
    activeSource = "reset"
    setActive(0)
    setExpanded({})
    if (viewport) viewport.scrollTop = 0
    void contentSearch.search(query(), { directories: nextDirs, immediate: true })
  }

  const toggleGroup = (sessionID: string, event: MouseEvent) => {
    event.stopPropagation()
    event.preventDefault()
    setExpanded((prev) => ({ ...prev, [sessionID]: !prev[sessionID] }))
  }

  const handleSelectMatch = (item: Entry, match: EntryMatch, event: MouseEvent) => {
    event.stopPropagation()
    if (!item.directory || !item.sessionID) return
    dialog.close()
    openSessionTarget(navigate, item.directory, item.sessionID, match.messageID, match.partID, item.searchQuery)
  }

  const handleScroll = (event: Event) => {
    const el = event.currentTarget as HTMLDivElement
    if (!contentSearch.hasMore() || contentSearch.loading() || contentSearch.loadingMore()) return
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 120) {
      void contentSearch.loadMore()
    }
  }

  createEffect(() => {
    const text = query()
    void contentSearch.search(text)
    activeSource = "reset"
    setActive(0)
    setExpanded({})
  })

  createEffect(() => {
    const item = contentSearch.results()[active()]
    if (activeSource === "pointer" || !item || !viewport) return
    viewport.querySelector<HTMLElement>(`[data-key="${CSS.escape(item.id)}"]`)?.scrollIntoView({ block: "nearest" })
  })

  const handleSelect = (item: Entry | undefined) => {
    if (!item?.directory || !item.sessionID) return
    dialog.close()
    openSessionTarget(navigate, item.directory, item.sessionID, item.messageID, item.partID, item.searchQuery)
  }

  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") return

    const results = contentSearch.results()
    if (event.key === "ArrowDown") {
      event.preventDefault()
      if (results.length) {
        activeSource = "keyboard"
        setActive((index) => Math.min(index + 1, results.length - 1))
      }
      return
    }
    if (event.key === "ArrowUp") {
      event.preventDefault()
      if (results.length) {
        activeSource = "keyboard"
        setActive((index) => Math.max(index - 1, 0))
      }
      return
    }
    if (event.key === "Enter" && !event.isComposing) {
      event.preventDefault()
      handleSelect(results[active()])
    }
  }

  return (
    <Dialog
      size="x-large"
      containerStyle={{
        width: "min(calc(100vw - 48px), 1120px)",
        height: "min(calc(100vh - 64px), 800px)",
      }}
      class="pt-4"
      transition
    >
      <div data-component="list" class="w-full h-full min-h-0 flex flex-col">
        <div data-slot="list-search-wrapper" class="w-full !flex-col !items-stretch gap-2">
          <div data-slot="list-search" class="w-full !flex-none flex items-center gap-2">
            <div data-slot="list-search-container" class="flex-1 min-w-0">
              <TextField
                autofocus
                variant="ghost"
                data-slot="list-search-input"
                type="text"
                value={query()}
                onChange={setQuery}
                onKeyDown={handleKeyDown}
                placeholder={language.t("dialog.contentSearch.placeholder")}
                spellcheck={false}
                autocorrect="off"
                autocomplete="off"
                autocapitalize="off"
              />
            </div>
            <Show when={query().trim() && typeof contentSearch.total() === "number" && !contentSearch.loading()}>
              <span
                data-testid="content-search-total"
                class="text-11-regular text-text-weak whitespace-nowrap shrink-0 pr-1"
              >
                {language.t("dialog.contentSearch.total", { count: String(contentSearch.total() ?? 0) })}
              </span>
            </Show>
          </div>
          <div
            data-testid="content-search-toolbar"
            class="w-full flex items-center justify-between gap-2 flex-wrap"
          >
            <div
              role="group"
              class="inline-flex items-stretch overflow-hidden rounded-[10px] border border-border-weak-base bg-[color-mix(in_srgb,var(--text-strong)_4.5%,var(--background-base))]"
            >
              <button
                type="button"
                data-testid="content-search-scope-all"
                aria-pressed={scope() === "all"}
                class="inline-flex items-center justify-center h-7 px-3 border-0 rounded-none text-12-medium leading-none whitespace-nowrap cursor-pointer select-none transition-colors"
                classList={{
                  "bg-[var(--surface-base-active)] text-text-strong": scope() === "all",
                  "bg-transparent text-text-weak hover:bg-[var(--surface-base-hover)] hover:text-text-strong":
                    scope() !== "all",
                }}
                onClick={() => handleScopeChange("all")}
              >
                {language.t("dialog.contentSearch.scope.all")}
              </button>
              <button
                type="button"
                data-testid="content-search-scope-opened"
                aria-pressed={scope() === "opened"}
                disabled={openedProjectDirectories().length === 0}
                class="inline-flex items-center justify-center h-7 px-3 border-0 rounded-none text-12-medium leading-none whitespace-nowrap cursor-pointer select-none transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                classList={{
                  "bg-[var(--surface-base-active)] text-text-strong": scope() === "opened",
                  "bg-transparent text-text-weak hover:bg-[var(--surface-base-hover)] hover:text-text-strong":
                    scope() !== "opened",
                }}
                onClick={() => handleScopeChange("opened")}
              >
                {language.t("dialog.contentSearch.scope.opened")}
              </button>
              <button
                type="button"
                data-testid="content-search-scope-current"
                aria-pressed={scope() === "current"}
                disabled={!currentDirectory()}
                title={currentProjectName()}
                class="inline-flex items-center justify-center h-7 px-3 border-0 rounded-none text-12-medium leading-none whitespace-nowrap cursor-pointer select-none transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                classList={{
                  "bg-[var(--surface-base-active)] text-text-strong": scope() === "current",
                  "bg-transparent text-text-weak hover:bg-[var(--surface-base-hover)] hover:text-text-strong":
                    scope() !== "current",
                }}
                onClick={() => handleScopeChange("current")}
              >
                {language.t("dialog.contentSearch.scope.current")}
              </button>
            </div>
            <div
              role="group"
              class="inline-flex items-stretch overflow-hidden rounded-[10px] border border-border-weak-base bg-[color-mix(in_srgb,var(--text-strong)_4.5%,var(--background-base))]"
            >
              <button
                type="button"
                data-testid="content-search-sort-relevance"
                aria-pressed={contentSearch.sort() === "relevance"}
                class="inline-flex items-center justify-center h-7 px-3 border-0 rounded-none text-12-medium leading-none whitespace-nowrap cursor-pointer select-none transition-colors"
                classList={{
                  "bg-[var(--surface-base-active)] text-text-strong": contentSearch.sort() === "relevance",
                  "bg-transparent text-text-weak hover:bg-[var(--surface-base-hover)] hover:text-text-strong":
                    contentSearch.sort() !== "relevance",
                }}
                onClick={() => handleSortChange("relevance")}
              >
                {language.t("dialog.contentSearch.sort.relevance")}
              </button>
              <button
                type="button"
                data-testid="content-search-sort-recent"
                aria-pressed={contentSearch.sort() === "recent"}
                class="inline-flex items-center justify-center h-7 px-3 border-0 rounded-none text-12-medium leading-none whitespace-nowrap cursor-pointer select-none transition-colors"
                classList={{
                  "bg-[var(--surface-base-active)] text-text-strong": contentSearch.sort() === "recent",
                  "bg-transparent text-text-weak hover:bg-[var(--surface-base-hover)] hover:text-text-strong":
                    contentSearch.sort() !== "recent",
                }}
                onClick={() => handleSortChange("recent")}
              >
                {language.t("dialog.contentSearch.sort.recent")}
              </button>
              <button
                type="button"
                data-testid="content-search-sort-created"
                aria-pressed={contentSearch.sort() === "created"}
                class="inline-flex items-center justify-center h-7 px-3 border-0 rounded-none text-12-medium leading-none whitespace-nowrap cursor-pointer select-none transition-colors"
                classList={{
                  "bg-[var(--surface-base-active)] text-text-strong": contentSearch.sort() === "created",
                  "bg-transparent text-text-weak hover:bg-[var(--surface-base-hover)] hover:text-text-strong":
                    contentSearch.sort() !== "created",
                }}
                onClick={() => handleSortChange("created")}
              >
                {language.t("dialog.contentSearch.sort.created")}
              </button>
            </div>
          </div>
        </div>
        <div
          ref={viewport}
          data-slot="list-viewport"
          class="min-h-0 flex-1 overflow-y-auto"
          onScroll={handleScroll}
        >
          <Show when={indexProgress()}>{indexProgress()}</Show>
          <Show when={indexDisabled()}>
            <div data-slot="list-empty-state">
              <div data-slot="list-message">{language.t("dialog.contentSearch.disabled")}</div>
            </div>
          </Show>
          <Show
            when={contentSearch.results().length > 0 && !indexDisabled()}
            fallback={
              <Show when={!indexDisabled()}>
                <div data-slot="list-empty-state">
                  <Show when={contentSearch.loading()}>
                    <div data-slot="list-message">{language.t("common.loading")}</div>
                  </Show>
                  <Show when={!contentSearch.loading() && contentSearch.error()}>
                    <div data-slot="list-message">{contentSearch.error()}</div>
                  </Show>
                  <Show when={!contentSearch.loading() && !contentSearch.error() && !query().trim()}>
                    <div class="flex flex-col gap-1.5 items-center max-w-sm text-center">
                      <div class="text-14-regular text-text-weak">{language.t("dialog.contentSearch.hint")}</div>
                      <div class="text-12-regular text-text-weak opacity-80">
                        {language.t("dialog.contentSearch.hint.detail")}
                      </div>
                    </div>
                  </Show>
                  <Show when={!contentSearch.loading() && !contentSearch.error() && !!query().trim()}>
                    <div data-slot="list-message">{language.t("palette.empty")}</div>
                  </Show>
                </div>
              </Show>
            }
          >
            <For each={contentSearch.results()}>
              {(item, index) => {
                const groupMatches = () => item.matches ?? []
                const hasGroup = () => groupMatches().length > 1
                const isExpanded = () => !!(item.sessionID && expanded()[item.sessionID])
                const roleLabel = (role?: string) =>
                  role === "user"
                    ? language.locale().startsWith("zh")
                      ? "你"
                      : "You"
                    : language.locale().startsWith("zh")
                      ? "助手"
                      : "Assistant"
                const hitCount = () => item.hits ?? (groupMatches().length > 0 ? groupMatches().length : 1)
                const hitLabel = () =>
                  item.matchSource === "title"
                    ? language.t("dialog.contentSearch.match.title")
                    : language.t("dialog.contentSearch.match.hits", { count: String(hitCount()) })
                const formatExact = (ts: number) => new Date(ts).toLocaleString()
                return (
                  <div
                    role="button"
                    tabIndex={0}
                    data-slot="list-item"
                    data-key={item.id}
                    data-active={index() === active()}
                    class="!items-start !py-2.5 cursor-pointer"
                    onClick={() => handleSelect(item)}
                    onMouseMove={(event) => {
                      if (event.movementX || event.movementY) {
                        activeSource = "pointer"
                        setActive(index())
                      }
                    }}
                    onKeyDown={handleKeyDown}
                  >
                    <div class="w-full grid grid-cols-[16px_minmax(0,1fr)] gap-x-3 gap-y-0.5 items-center rounded-md pl-1 min-w-0">
                      <div class="size-4 flex items-center justify-center shrink-0" data-slot="content-search-icon">
                        <Show
                          when={item.channelAdvisor}
                          fallback={<Icon name="bubble-5" size="small" class="shrink-0 text-icon-weak" />}
                        >
                          {(advisor) => (
                            <span
                              data-slot="session-channel"
                              data-channel={advisor()}
                              title={CHANNEL_LABELS[advisor()] ?? advisor()}
                              class="shrink-0 flex items-center justify-center text-icon-weak"
                            >
                              <ChannelIcon id={advisor()} class="size-4" />
                            </span>
                          )}
                        </Show>
                      </div>
                      <div class="flex items-center gap-2 min-w-0" data-slot="content-search-header">
                        <span class="text-12-medium text-text-strong truncate min-w-0">{item.title}</span>
                        <Show when={item.project}>
                          <span
                            data-slot="content-search-project"
                            title={item.directory || item.project}
                            class="text-11-regular text-text-weak bg-surface-raised-base border border-border-weak-base rounded-full px-2 py-0.25 shrink-0 max-w-[140px] truncate"
                          >
                            {item.project}
                          </span>
                        </Show>
                        <Show when={item.updated}>
                          {(ts) => (
                            <span
                              data-slot="content-search-updated"
                              title={`${language.t("dialog.contentSearch.time.active")}: ${formatExact(ts())}`}
                              class="text-11-regular text-text-weak whitespace-nowrap shrink-0"
                            >
                              {language.t("dialog.contentSearch.time.active")}{" "}
                              {getRelativeTime(new Date(ts()).toISOString(), language.t)}
                            </span>
                          )}
                        </Show>
                        <Show when={item.created}>
                          {(ts) => (
                            <span
                              data-slot="content-search-created"
                              title={`${language.t("dialog.contentSearch.time.created")}: ${formatExact(ts())}`}
                              class="text-11-regular text-text-weak opacity-75 whitespace-nowrap shrink-0"
                            >
                              {language.t("dialog.contentSearch.time.created")}{" "}
                              {getRelativeTime(new Date(ts()).toISOString(), language.t)}
                            </span>
                          )}
                        </Show>
                        <div class="ml-auto flex items-center gap-1 shrink-0">
                          <Show
                            when={hasGroup()}
                            fallback={
                              <span
                                data-slot="content-search-hits"
                                class="text-11-regular text-text-weak bg-surface-raised-base border border-border-weak-base rounded-full px-2 py-0.25 whitespace-nowrap"
                              >
                                {hitLabel()}
                              </span>
                            }
                          >
                            <button
                              type="button"
                              data-slot="content-search-hits"
                              class="text-11-regular text-text-weak hover:text-text-strong bg-surface-raised-base border border-border-weak-base rounded-full px-2 py-0.25 whitespace-nowrap transition-colors cursor-pointer"
                              onClick={(event) => item.sessionID && toggleGroup(item.sessionID, event)}
                            >
                              {hitLabel()}
                            </button>
                          </Show>
                          <div class="w-5 flex items-center justify-center shrink-0">
                            <Show when={hasGroup()}>
                              <button
                                type="button"
                                data-testid="content-search-group-toggle"
                                aria-expanded={isExpanded()}
                                aria-label={
                                  isExpanded()
                                    ? language.t("dialog.contentSearch.group.collapse")
                                    : language.t("dialog.contentSearch.group.expand")
                                }
                                class="size-5 inline-flex items-center justify-center rounded text-icon-weak hover:text-text-strong hover:bg-surface-raised-base transition-colors cursor-pointer"
                                onClick={(event) => item.sessionID && toggleGroup(item.sessionID, event)}
                              >
                                <Icon
                                  name={isExpanded() ? "chevron-down" : "chevron-right"}
                                  size="small"
                                  class="size-3.5 shrink-0"
                                />
                              </button>
                            </Show>
                          </div>
                        </div>
                      </div>
                      <Show
                        when={isExpanded() && hasGroup()}
                        fallback={
                          <Show when={item.snippet}>
                            <div class="col-start-2 flex items-center gap-1.5 min-w-0">
                              <Show when={item.role === "user" || item.role === "assistant"}>
                                <span class="text-11-regular text-text-weak bg-surface-raised-base border border-border-weak-base rounded px-1 py-0 shrink-0 whitespace-nowrap">
                                  {roleLabel(item.role)}
                                </span>
                              </Show>
                              <span class="text-13-regular text-text-weak truncate text-left min-w-0">
                                {renderSnippet(item.snippet!)}
                              </span>
                            </div>
                          </Show>
                        }
                      >
                        <div
                          data-testid="content-search-group-matches"
                          class="col-start-2 mt-1 flex flex-col gap-1 border-l border-border-weak-base pl-2.5 min-w-0"
                        >
                          <For each={groupMatches()}>
                            {(match) => (
                              <button
                                type="button"
                                data-testid="content-search-group-match"
                                class="w-full flex items-center gap-2 rounded px-1.5 py-1 text-left hover:bg-surface-raised-base transition-colors cursor-pointer min-w-0"
                                onClick={(event) => handleSelectMatch(item, match, event)}
                              >
                                <Show when={match.role === "user" || match.role === "assistant"}>
                                  <span class="text-11-regular text-text-weak bg-surface-raised-base border border-border-weak-base rounded px-1 py-0 shrink-0 whitespace-nowrap">
                                    {roleLabel(match.role)}
                                  </span>
                                </Show>
                                <span class="text-13-regular text-text-weak truncate min-w-0 flex-1">
                                  {renderSnippet(match.snippet)}
                                </span>
                                <Show when={match.time > 0}>
                                  <span class="text-11-regular text-text-weak whitespace-nowrap shrink-0">
                                    {getRelativeTime(new Date(match.time).toISOString(), language.t)}
                                  </span>
                                </Show>
                              </button>
                            )}
                          </For>
                        </div>
                      </Show>
                    </div>
                  </div>
                )
              }}
            </For>
            <Show when={contentSearch.hasMore()}>
              <div class="flex justify-center py-2">
                <button
                  type="button"
                  data-testid="content-search-load-more"
                  disabled={contentSearch.loadingMore()}
                  class="px-3 py-1 text-12-medium text-text-weak hover:text-text-strong bg-surface-raised-base border border-border-weak-base rounded-md transition-colors cursor-pointer disabled:opacity-50"
                  onClick={() => void contentSearch.loadMore()}
                >
                  {contentSearch.loadingMore()
                    ? language.t("common.loading")
                    : language.t("dialog.contentSearch.loadMore")}
                </button>
              </div>
            </Show>
          </Show>
        </div>
      </div>
    </Dialog>
  )
}
