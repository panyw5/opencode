import { For, Show, createEffect, createMemo, on, onCleanup, onMount, untrack } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { useNavigate } from "@solidjs/router"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { Button } from "@opencode-ai/ui/button"
import { Dialog } from "@opencode-ai/ui/dialog"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { showToast } from "@opencode-ai/ui/toast"
import type { Project, Session, SessionFork, Workspace } from "@opencode-ai/sdk/v2/client"
import { useSessionGraph } from "@/context/session-graph"
import { useGlobalSDK } from "@/context/global-sdk"
import { useLayout } from "@/context/layout"
import { useLanguage } from "@/context/language"
import { useServer, serverName, ServerConnection } from "@/context/server"
import { domainFromDirectory, extraAgents } from "@/pages/layout/extra-agents"
import { Persist, persisted } from "@/utils/persist"
import {
  graphModel,
  graphSessionHref,
  sourceAnchor,
  visibleGraph,
  validViewport,
  type GraphNode,
  type GraphEdge,
  type Viewport,
} from "./model"
import { SessionGraphCanvas } from "./canvas"
import { DialogForkBranch } from "./fork-dialog"
import { DialogSourceAnchor } from "./anchor-dialog"
import { canRetryFork, forkFailure } from "./fork-state"
import "./session-graph.css"
import { graphNodeScope, graphViewKey, type SessionGraphScope } from "./scope"

type SavedView = { viewport?: Viewport; selected?: string; incoming: string[]; outgoing: string[]; at: number }

export function DialogCurrentSessionGraph(props: { directory: string; sessionID: string; global?: boolean }) {
  const sdk = useGlobalSDK()
  const language = useLanguage()
  const [state, setState] = createStore({ session: undefined as Session | undefined, loading: false, error: "" })
  let active = true
  onCleanup(() => {
    active = false
  })
  const load = async () => {
    if (state.loading) return
    setState({ loading: true, error: "" })
    try {
      // This is the authorized current-session lookup, not a graph query that
      // expands its scope by focus. Mount the graph only with explicit owner metadata.
      const result = await sdk
        .forDomain(domainFromDirectory(props.directory))
        .createClient({ directory: props.directory, throwOnError: true })
        .session.get({ sessionID: props.sessionID })
      if (active && result.data) {
        console.debug(
          `[session-graph] current entry source=${result.data.id} workspace=${result.data.workspaceID ?? "local"}`,
        )
        setState("session", result.data)
      }
    } catch (error) {
      if (active) setState("error", forkFailure(error).message)
    } finally {
      if (active) setState("loading", false)
    }
  }
  onMount(() => void load())
  return (
    <Show
      when={state.session}
      fallback={
        <Dialog title={language.t("sessionGraph.title")}>
          <div class="session-fork-form">
            <p role={state.error ? "alert" : "status"}>{state.error || language.t("common.loading")}</p>
            <Show when={state.error}>
              <Button onClick={() => void load()}>{language.t("prompt.session.retry")}</Button>
            </Show>
          </div>
        </Dialog>
      }
    >
      {(session) => (
        <DialogSessionGraph
          directory={session().directory}
          workspace={session().workspaceID}
          projectID={session().projectID}
          focus={session().id}
          global={props.global}
        />
      )}
    </Show>
  )
}

export function DialogSessionGraph(
  props: SessionGraphScope & { projectID?: string; focus?: string; global?: boolean },
) {
  const language = useLanguage()
  const layout = useLayout()
  const sdk = useGlobalSDK()
  const server = useServer()
  const dialog = useDialog()
  const navigate = useNavigate()
  const [state, setState] = createStore({
    directory: props.directory,
    workspace: props.workspace,
    projectID: props.projectID,
    focus: props.global ? undefined : props.focus,
    scope: "project" as "project" | "directory",
    subagent: false,
    consultation: false,
    search: "",
    kind: "",
    status: "",
    selected: props.focus,
    mobile: "graph",
    reveal: 0,
    collapsed: { incoming: [] as string[], outgoing: [] as string[] },
    operation: undefined as SessionFork | undefined,
    projects: [] as Project[],
    workspaces: [] as Workspace[],
    workspaceError: "",
    session: undefined as Session | undefined,
    operationError: "",
    operationBusy: false,
  })
  const [saved, setSaved, , ready] = persisted(
    Persist.global("session.graph.views.v1"),
    createStore({ entries: {} as Record<string, SavedView> }),
  )
  const domain = () => domainFromDirectory(state.directory)
  const runtime = () => sdk.forDomain(domain())
  const originURL = runtime().url
  const originDomain = domain()
  const current = () =>
    runtime().url === originURL &&
    domain() === originDomain &&
    state.directory === props.directory &&
    state.workspace === props.workspace
      ? props.focus
      : undefined
  const client = () => runtime().createClient({ directory: state.directory, throwOnError: true })
  const requestScope = (): SessionGraphScope => ({ directory: state.directory, workspace: state.workspace })
  createEffect(
    on(
      () => `${runtime().url}#${runtime().version}:${domain()}`,
      async () => {
        let active = true
        onCleanup(() => {
          active = false
        })
        setState("projects", [])
        try {
          const response = await runtime().client.project.list()
          if (active) setState("projects", response.data ?? [])
        } catch (error) {
          if (active) console.debug(`[session-graph] project metadata unavailable: ${forkFailure(error).message}`)
        }
      },
    ),
  )
  const catalogDirectory = createMemo(
    () =>
      (
        state.projects.find((project) => project.id === state.projectID) ??
        state.projects.find(
          (project) => project.worktree === state.directory || project.sandboxes.includes(state.directory),
        )
      )?.worktree ?? (state.workspace ? undefined : state.directory),
  )
  createEffect(
    on(
      () => [runtime().url, runtime().version, domain(), catalogDirectory()] as const,
      async () => {
        let active = true
        onCleanup(() => {
          active = false
        })
        setState({ workspaces: [], workspaceError: "" })
        try {
          // Workspace discovery stays on the control plane. Graph/operation calls
          // use the selected explicit workspace; a focus ID never expands scope.
          const result = await runtime().client.experimental.workspace.list({ directory: catalogDirectory() })
          if (active) setState("workspaces", result.data ?? [])
        } catch (error) {
          if (active) setState("workspaceError", forkFailure(error).message)
        }
      },
    ),
  )
  const relations = () =>
    ["fork", ...(state.subagent ? ["subagent"] : []), ...(state.consultation ? ["consultation"] : [])].join(",")
  const query = useSessionGraph().watch({
    get directory() {
      return state.directory
    },
    get workspace() {
      return state.workspace
    },
    get domain() {
      return domain()
    },
    get scope() {
      return state.scope
    },
    get focus() {
      return state.focus
    },
    get relationTypes() {
      return relations()
    },
    depth: 4,
    limit: 100,
  })
  const key = createMemo(() =>
    graphViewKey({
      server: runtime().url,
      domain: domain(),
      ...requestScope(),
      scope: state.scope,
      focus: state.focus,
      relations: relations(),
    }),
  )
  const [view, setView] = createStore({ viewport: undefined as Viewport | undefined })
  createEffect(
    on(
      () => [key(), ready()] as const,
      ([key, loaded]) => {
        if (!loaded) return
        const previous = untrack(() => saved.entries[key])
        setView("viewport", validViewport(previous?.viewport))
        setState({
          selected: previous?.selected ?? state.focus,
          collapsed: { incoming: previous?.incoming ?? [], outgoing: previous?.outgoing ?? [] },
        })
      },
    ),
  )
  let saveTimer: ReturnType<typeof setTimeout> | undefined
  const save = () => {
    if (!ready()) return
    const current = key()
    const entry: SavedView = {
      viewport: view.viewport && { ...view.viewport },
      selected: state.selected,
      incoming: [...state.collapsed.incoming],
      outgoing: [...state.collapsed.outgoing],
      at: Date.now(),
    }
    const entries = Object.fromEntries(
      Object.entries({ ...saved.entries, [current]: entry })
        .sort((a, b) => b[1].at - a[1].at)
        .slice(0, 24),
    )
    setSaved("entries", reconcile(entries))
  }
  createEffect(() => {
    key()
    view.viewport
    state.selected
    state.collapsed.incoming
    state.collapsed.outgoing
    clearTimeout(saveTimer)
    saveTimer = setTimeout(save, 200)
  })
  onCleanup(() => {
    clearTimeout(saveTimer)
    save()
  })
  const model = createMemo(() => graphModel(query.state.page))
  const visible = createMemo(() => {
    const collapsed = visibleGraph(model(), state.collapsed)
    const nodes = collapsed.nodes.filter(
      (node) =>
        (!state.kind || node.kind === state.kind) &&
        (!state.status ||
          (state.status === "archived"
            ? node.archived
            : state.status === "deleted"
              ? node.access === "deleted"
              : node.runtime === state.status)),
    )
    const ids = new Set(nodes.map((node) => node.id))
    return { nodes, edges: collapsed.edges.filter((edge) => ids.has(edge.source) && ids.has(edge.target)) }
  })
  const matches = createMemo(() =>
    model().nodes.filter(
      (node) =>
        `${node.title ?? ""} ${node.id}`.toLocaleLowerCase().includes(state.search.toLocaleLowerCase()) &&
        (!state.kind || node.kind === state.kind) &&
        (!state.status ||
          (state.status === "archived"
            ? node.archived
            : state.status === "deleted"
              ? node.access === "deleted"
              : node.runtime === state.status)),
    ),
  )
  const selected = createMemo(() => model().nodes.find((node) => node.id === state.selected))
  const origins = createMemo(() => model().edges.filter((edge) => edge.target === state.selected))
  const directories = createMemo(() => [
    ...new Set([
      state.directory,
      ...layout.projects.list().flatMap((project) => [project.worktree, ...(project.sandboxes ?? [])]),
      ...state.projects
        .filter((project) => project.visibility === "user")
        .flatMap((project) => [project.worktree, ...project.sandboxes])
        .filter(Boolean),
      ...extraAgents
        .filter((agent) => server.list.some((connection) => connection.integration === agent.id))
        .map((agent) => agent.directory),
    ]),
  ])
  const select = (id: string) => setState({ selected: id, mobile: "details" })
  const reveal = (id: string) => {
    setState({
      selected: id,
      collapsed: { incoming: [], outgoing: [] },
      kind: "",
      status: "",
      mobile: "graph",
      reveal: state.reveal + 1,
    })
  }
  const open = (node: GraphNode, messageID?: string) => {
    const href = graphSessionHref(node, base64Encode, messageID)
    if (!href) return
    save()
    layout.sessionBar.open(node.directory!, node.id, node.title)
    dialog.close()
    navigate(href)
  }
  let forkOpened = false
  const fork = (node: GraphNode, automatic = false) => {
    if (forkOpened || !node.directory || node.access !== "live") return
    forkOpened = true
    save()
    const scope = graphNodeScope(requestScope(), node)
    dialog.show(() => (
      <DialogForkBranch {...scope} sessionID={node.id} automatic={automatic} onRefresh={() => void query.refresh()} />
    ))
  }
  const jump = async (edge: GraphEdge) => {
    const source = model().nodes.find((node) => node.id === edge.source)
    const anchor = sourceAnchor(edge)
    if (!source?.openable || !source.directory || !anchor) {
      showToast({ title: language.t("sessionGraph.anchorUnavailable") })
      return
    }
    save()
    dialog.show(() => (
      <DialogSourceAnchor
        {...graphNodeScope(requestScope(), source)}
        sessionID={source.id}
        messageID={anchor.messageID}
        store={anchor.store as "legacy" | "v2"}
        side={edge.anchor?.kind === "message" ? edge.anchor.side : "after"}
        onRefresh={() => void query.refresh()}
      />
    ))
  }
  let generation = 0
  let disposed = false
  onCleanup(() => {
    disposed = true
    generation++
  })
  createEffect(
    on(
      () => [state.selected, key(), selected()?.fork?.id, query.state.page?.snapshotVersion] as const,
      async () => {
        const token = ++generation
        setState({ operation: undefined, session: undefined, operationError: "" })
        const node = selected()
        if (!node || node.access !== "live" || !node.directory) return
        const scope = graphNodeScope(requestScope(), node)
        void runtime()
          .createClient({ directory: node.directory, throwOnError: true })
          .session.get({ ...scope, sessionID: node.id })
          .then((result) => {
            if (!disposed && token === generation) setState("session", result.data)
          })
          .catch((error) => {
            if (!disposed && token === generation) setState("operationError", forkFailure(error).message)
          })
        if (!node.fork) return
        try {
          const result = await client().session.forkOperation({ ...scope, forkID: node.fork.id })
          if (!disposed && token === generation) setState("operation", result.data)
        } catch (error) {
          if (!disposed && token === generation) setState("operationError", forkFailure(error).message)
        }
      },
    ),
  )
  const operate = async (action: "retry" | "cancel") => {
    if (!state.operation || state.operationBusy) return
    const operation = state.operation
    const scope = selected() ? graphNodeScope(requestScope(), selected()!) : requestScope()
    const requestClient = client()
    const token = generation
    setState({ operationBusy: true, operationError: "" })
    try {
      if (action === "retry" && canRetryFork(operation))
        await requestClient.session.forkRetry({ ...scope, forkID: operation.id })
      else if (action === "cancel" && operation.status !== "ready")
        await requestClient.session.forkCancel({ ...scope, forkID: operation.id })
      const result = await requestClient.session.forkOperation({ ...scope, forkID: operation.id })
      if (!disposed && token === generation) {
        setState("operation", result.data)
        void query.refresh()
      }
    } catch (error) {
      if (!disposed && token === generation) setState("operationError", forkFailure(error).message)
    } finally {
      if (!disposed) setState("operationBusy", false)
    }
  }
  const collapse = (direction: "incoming" | "outgoing", id: string) =>
    setState("collapsed", direction, (ids) => (ids.includes(id) ? ids.filter((item) => item !== id) : [...ids, id]))
  const explore = (id: string) => {
    save()
    setState({ focus: id, selected: id, mobile: "graph", collapsed: { incoming: [], outgoing: [] } })
  }
  return (
    <Dialog
      title={language.t("sessionGraph.title")}
      size="x-large"
      class="session-graph-dialog"
      containerStyle={{ width: "min(1280px, calc(100vw - 24px))", height: "min(840px, calc(100dvh - 24px))" }}
    >
      <div class="session-graph" data-component="session-graph" data-mobile={state.mobile}>
        <div class="session-graph-filters">
          <label>
            {language.t("sessionGraph.server")}
            <select
              aria-label={language.t("sessionGraph.server")}
              value={server.key}
              onChange={(event) => {
                save()
                const connection = server.list.find((item) => ServerConnection.key(item) === event.currentTarget.value)
                if (!connection) return
                const agent = extraAgents.find((agent) => agent.id === connection.integration)
                server.setActive(ServerConnection.key(connection))
                setState({
                  directory: agent?.directory ?? props.directory,
                  workspace: undefined,
                  projectID: undefined,
                  focus: undefined,
                  selected: undefined,
                })
              }}
            >
              <For each={server.list}>
                {(connection) => <option value={ServerConnection.key(connection)}>{serverName(connection)}</option>}
              </For>
            </select>
          </label>
          <label>
            {language.t("sessionGraph.project")}
            <select
              aria-label={language.t("sessionGraph.project")}
              value={state.directory}
              onChange={(event) => {
                save()
                const directory = event.currentTarget.value
                const project = state.projects.find(
                  (project) => project.worktree === directory || project.sandboxes.includes(directory),
                )
                setState({
                  directory,
                  workspace: undefined,
                  projectID: project?.id,
                  focus: undefined,
                  selected: undefined,
                })
              }}
            >
              <For each={directories()}>{(directory) => <option value={directory}>{directory}</option>}</For>
            </select>
          </label>
          <label>
            {language.t("sessionGraph.workspace")}
            <select
              aria-label={language.t("sessionGraph.workspace")}
              value={state.workspace ?? ""}
              title={state.workspaceError || undefined}
              onChange={(event) => {
                save()
                const workspace = state.workspaces.find((workspace) => workspace.id === event.currentTarget.value)
                if (event.currentTarget.value && !workspace) return
                const directory = workspace?.directory ?? catalogDirectory() ?? state.directory
                console.debug(
                  `[session-graph] scope select workspace=${workspace?.id ?? "local"} directory=${directory}`,
                )
                setState({
                  workspace: workspace?.id,
                  projectID: workspace?.projectID,
                  directory,
                  focus: undefined,
                  selected: undefined,
                })
              }}
            >
              <option value="" selected={!state.workspace}>
                {language.t("sessionGraph.workspace.local")}
              </option>
              <Show when={state.workspace && !state.workspaces.some((workspace) => workspace.id === state.workspace)}>
                <option value={state.workspace} selected>
                  {state.workspace}
                </option>
              </Show>
              <For each={state.workspaces}>
                {(workspace) => (
                  <option value={workspace.id} selected={workspace.id === state.workspace}>
                    {workspace.name ? `${workspace.name} · ${workspace.id}` : workspace.id}
                  </option>
                )}
              </For>
            </select>
          </label>
          <label>
            {language.t("sessionGraph.scope")}
            <select
              value={state.scope}
              onChange={(event) => {
                save()
                setState("scope", event.currentTarget.value as typeof state.scope)
              }}
            >
              <option value="project">{language.t("sessionGraph.scope.project")}</option>
              <option value="directory">{language.t("sessionGraph.scope.directory")}</option>
            </select>
          </label>
          <Button
            variant="ghost"
            disabled={!state.focus && !current()}
            onClick={() => {
              save()
              setState({ focus: state.focus ? undefined : current(), selected: current() })
            }}
          >
            {language.t(state.focus ? "sessionGraph.all" : "sessionGraph.family")}
          </Button>
          <Button variant="ghost" disabled={query.state.loading} onClick={() => void query.refresh()}>
            {language.t("sessionGraph.refresh")}
          </Button>
        </div>
        <div class="session-graph-toolbar">
          <input
            type="search"
            class="session-graph-search"
            aria-label={language.t("sessionGraph.search")}
            placeholder={language.t("sessionGraph.search")}
            title={language.t("sessionGraph.searchHint")}
            value={state.search}
            onInput={(event) => setState("search", event.currentTarget.value)}
          />
          <label>
            <input
              type="checkbox"
              checked={state.subagent}
              onChange={(event) => {
                save()
                setState("subagent", event.currentTarget.checked)
              }}
            />
            {language.t("sessionGraph.relation.subagent")}
          </label>
          <label>
            <input
              type="checkbox"
              checked={state.consultation}
              onChange={(event) => {
                save()
                setState("consultation", event.currentTarget.checked)
              }}
            />
            {language.t("sessionGraph.relation.consultation")}
          </label>
          <select
            aria-label={language.t("sessionGraph.filter.kind")}
            value={state.kind}
            onChange={(event) => setState("kind", event.currentTarget.value)}
          >
            <option value="">{language.t("sessionGraph.filter.kind")}</option>
            <For each={["native", "acp", "cli", "subagent", "consultation", "v2", "unknown"] as const}>
              {(kind) => <option value={kind}>{language.t(`sessionGraph.kind.${kind}`)}</option>}
            </For>
          </select>
          <select
            aria-label={language.t("sessionGraph.filter.status")}
            value={state.status}
            onChange={(event) => setState("status", event.currentTarget.value)}
          >
            <option value="">{language.t("sessionGraph.filter.status")}</option>
            <For each={["idle", "busy", "retry", "unknown"] as const}>
              {(status) => <option value={status}>{language.t(`sessionGraph.runtime.${status}`)}</option>}
            </For>
            <option value="archived">{language.t("sessionGraph.archived")}</option>
            <option value="deleted">{language.t("sessionGraph.access.deleted")}</option>
          </select>
        </div>
        <Show when={state.search}>
          <div class="session-graph-results" aria-label={language.t("sessionGraph.search")}>
            <For each={matches()} fallback={<p>{language.t("sessionGraph.noResults")}</p>}>
              {(node) => (
                <Button variant="ghost" onClick={() => reveal(node.id)}>
                  {node.title ?? node.id}
                </Button>
              )}
            </For>
          </div>
        </Show>
        <div class="session-graph-mobile-switch">
          <Button aria-pressed={state.mobile === "graph"} onClick={() => setState("mobile", "graph")}>
            {language.t("sessionGraph.showGraph")}
          </Button>
          <Button aria-pressed={state.mobile === "details"} onClick={() => setState("mobile", "details")}>
            {language.t("sessionGraph.showDetails")}
          </Button>
        </div>
        <Show when={query.state.error}>
          <p role="alert" class="session-graph-error">
            {forkFailure(query.state.error).message}
          </p>
        </Show>
        <div class="session-graph-body">
          <div class="session-graph-main">
            <Show when={ready()}>
              <SessionGraphCanvas
                model={visible()}
                current={current()}
                selected={state.selected}
                viewKey={`${key()}:${ready()}`}
                initialViewport={view.viewport}
                reveal={state.reveal}
                onViewport={(viewport) => setView("viewport", viewport)}
                onSelect={select}
                onOpen={open}
              />
            </Show>
            <p class="session-graph-help" aria-live="polite">
              {query.state.loading
                ? language.t("sessionGraph.loading")
                : model().nodes.length
                  ? language.t("sessionGraph.count", { visible: visible().nodes.length, total: model().nodes.length })
                  : language.t("sessionGraph.empty")}{" "}
              · {language.t("sessionGraph.legend")}
            </p>
            <Show when={query.state.page?.truncated}>
              <p class="session-graph-help">{language.t("sessionGraph.truncated")}</p>
            </Show>
            <Show when={query.state.page?.ancestorsTruncated}>
              <p class="session-graph-help">{language.t("sessionGraph.ancestorsTruncated")}</p>
            </Show>
            <Show when={query.state.page?.nextCursor}>
              <Button disabled={query.state.loading} onClick={() => void query.next()}>
                {language.t("sessionGraph.more")}
              </Button>
            </Show>
          </div>
          <aside class="session-graph-details" aria-label={language.t("sessionGraph.details")}>
            <Show when={selected()} fallback={<p>{language.t("sessionGraph.selectNode")}</p>}>
              {(node) => (
                <>
                  <h3>{node().title ?? language.t(`sessionGraph.access.${node().access}`)}</h3>
                  <p>
                    <code>{node().id}</code>
                  </p>
                  <p>
                    {language.t(`sessionGraph.kind.${node().kind}`)} ·{" "}
                    {language.t(`sessionGraph.access.${node().access}`)}
                  </p>
                  <p>
                    {language.t(`sessionGraph.runtime.${node().runtime}`)}
                    <Show when={node().archived}> · {language.t("sessionGraph.archived")}</Show>
                  </p>
                  <Show when={state.session}>
                    {(session) => (
                      <p>
                        {language.t("sessionGraph.agentModel")}:{" "}
                        {session().external?.advisor ?? session().channel?.advisor ?? session().agent ?? "OpenCode"} ·{" "}
                        {session().channel?.model ?? session().model?.id ?? language.t("sessionGraph.kind.unknown")}
                      </p>
                    )}
                  </Show>
                  <Show when={node().directory}>
                    <p class="session-graph-muted">{node().directory}</p>
                  </Show>
                  <p>{language.t("sessionGraph.unexpanded", node().unexpanded)}</p>
                  <div class="session-graph-detail-list">
                    <Button disabled={!node().openable} onClick={() => open(node())}>
                      {language.t("sessionGraph.open")}
                    </Button>
                    <Button disabled={node().access === "restricted"} onClick={() => explore(node().id)}>
                      {language.t("sessionGraph.focus")}
                    </Button>
                    <Button
                      variant="primary"
                      disabled={node().access !== "live" || !node().directory}
                      onClick={() => fork(node(), true)}
                    >
                      {language.t("sessionGraph.automatic")}
                    </Button>
                    <Button
                      disabled={
                        node().access !== "live" ||
                        !node().capabilities.strategies.some((capability) => capability.availability !== "unavailable")
                      }
                      onClick={() => fork(node())}
                    >
                      {language.t("sessionGraph.create")}
                    </Button>
                    <For each={["incoming", "outgoing"] as const}>
                      {(direction) => (
                        <Button
                          aria-expanded={!state.collapsed[direction].includes(node().id)}
                          onClick={() => collapse(direction, node().id)}
                        >
                          {language.t(
                            `sessionGraph.${state.collapsed[direction].includes(node().id) ? "expand" : "collapse"}.${direction}`,
                          )}
                        </Button>
                      )}
                    </For>
                  </div>
                  <section>
                    <For each={origins()} fallback={<p>{language.t("sessionGraph.noOrigin")}</p>}>
                      {(edge) => (
                        <div class="session-graph-detail-list">
                          <p>
                            {language.t(`sessionGraph.relation.${edge.type}`)} <code>{edge.source}</code>
                          </p>
                          <Show when={edge.strategy}>
                            <p>{language.t(`sessionGraph.strategy.${edge.strategy!}`)}</p>
                          </Show>
                          <Show when={edge.anchor}>
                            <p>
                              {edge.anchor?.kind === "message"
                                ? `${language.t(edge.anchor.side === "before" ? "sessionGraph.anchor.before" : "sessionGraph.anchor.after")} · ${edge.anchor.messageID}`
                                : language.t(
                                    edge.anchor?.basis === "agent-tail"
                                      ? "sessionGraph.anchor.remote"
                                      : "sessionGraph.anchor.local",
                                  )}
                            </p>
                          </Show>
                          <Show when={edge.resolvedAnchor}>
                            <p class="session-graph-muted">
                              {edge.resolvedAnchor?.store} · {edge.resolvedAnchor?.precision} ·{" "}
                              {edge.resolvedAnchor?.cutoffID}
                            </p>
                          </Show>
                          <Show when={edge.type === "fork"}>
                            <Show
                              when={sourceAnchor(edge)}
                              fallback={
                                <p>
                                  {language.t(
                                    edge.precision === "agent-tail"
                                      ? "sessionGraph.remoteAnchor"
                                      : "sessionGraph.emptyAnchor",
                                  )}
                                </p>
                              }
                            >
                              <Button onClick={() => void jump(edge)}>{language.t("sessionGraph.jump")}</Button>
                            </Show>
                          </Show>
                        </div>
                      )}
                    </For>
                  </section>
                  <section>
                    <For each={node().capabilities.strategies}>
                      {(capability) => (
                        <p>
                          {language.t(`sessionGraph.strategy.${capability.strategy}`)}:{" "}
                          {language.t(`sessionGraph.availability.${capability.availability}`)}{" "}
                          <span class="session-graph-muted">{capability.reason}</span>
                        </p>
                      )}
                    </For>
                  </section>
                  <Show when={state.operation}>
                    {(operation) => (
                      <section>
                        <p>
                          {language.t(`sessionGraph.fork.${operation().status}`)} · {operation().phase}
                        </p>
                        <p>
                          {operation().targetBackend.advisor ?? "OpenCode"} · {operation().targetBackend.model}
                        </p>
                        <p>{new Date(Number(operation().timeCreated)).toLocaleString(language.intl())}</p>
                        <Show when={operation().error}>
                          <p class="session-graph-error">
                            {operation().error?.code}: {operation().error?.message}
                          </p>
                        </Show>
                        <Show when={operation().remoteOutcome === "unknown"}>
                          <p>{language.t("sessionGraph.unknownOutcome")}</p>
                        </Show>
                        <Show when={operation().seed}>
                          {(seed) => (
                            <p data-seed-delivery={seed().delivery}>
                              {language.t(`sessionGraph.seed.${seed().delivery}`)}
                            </p>
                          )}
                        </Show>
                        <Show when={operation().status !== "ready"}>
                          <div class="session-graph-actions">
                            <Button
                              disabled={state.operationBusy || !canRetryFork(operation())}
                              onClick={() => void operate("retry")}
                            >
                              {language.t("sessionGraph.retryOperation")}
                            </Button>
                            <Button disabled={state.operationBusy} onClick={() => void operate("cancel")}>
                              {language.t("common.cancel")}
                            </Button>
                          </div>
                        </Show>
                      </section>
                    )}
                  </Show>
                  <Show when={state.operationError}>
                    <p role="alert">{state.operationError}</p>
                  </Show>
                </>
              )}
            </Show>
          </aside>
        </div>
      </div>
    </Dialog>
  )
}
