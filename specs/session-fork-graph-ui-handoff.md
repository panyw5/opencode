# Unified Session Graph: UI Handoff

Latest repair/revalidation: `session-fork-graph-ui-round5.md` (2026-12-09), following
the retained ACP activation and checkpoint-wire repairs. The results below
are the original round-1 history, not the latest acceptance matrix.

2026-12-08. Workflow step 4 only. This hands off the SolidJS graph and unified creation UI, not the real ACP/context independence/performance acceptance or independent review in steps 5 and 6.

## Files and Entry Points

- `packages/app/src/components/session-graph/model.ts`: independent metadata graph model, ancestor/descendant traversal and visibility, deterministic layered layout adapter, topology-only signature, viewport math and actual-directory navigation. No title inference, parentID mutation, arbitrary reconnection or merging.
- `canvas.tsx` and `session-graph.css` in that folder: SVG directed edges and viewport-culled HTML cards using the existing design tokens and buttons. Fork edges are solid; optional subagent/consultation edges are dashed. Drag empty space to pan, wheel/buttons to zoom, Home to fit, arrows to select, Enter to open. A node's title opens its existing session tab; its metadata button selects details. Keyboard controls are canvas-local, not assumed global command defaults.
- `dialog.tsx`: current family and selected-project global graph, server/project/directory/type/state controls, loaded-metadata search/reveal, pagination, truncation and continuation hints, ancestor/descendant folding, node details, operation state/retry/cancel and source anchors. Project choices include the server's known user-visible projects, not only opened sidebar projects. A global graph is one authorized project/server at a time, not a synthetic union across servers.
- `fork-dialog.tsx` and `fork-state.ts`: common strategy/anchor/target form, capability explanations, preview/snapshot validation, seed text/omissions/consent, independent target selection and explicit error/operation handling. Source consultations remain read-only. ACP native requires actual agent-tail negotiation; historical ACP anchors are not offered as supported. No automatic strategy fallback.
- `anchor-dialog.tsx`: exact source message inspection. Legacy messages use the scoped message endpoint; V2 uses explicit 100-message pages, with repeat-cursor protection and user-driven older-page search. Missing/deleted/restricted sources show an explanation. Opening a legacy assistant anchor navigates to its containing user turn, while the inspector shows the exact assistant message. The existing main session view does not render V2 history; V2 inspection is provided here rather than pretending that view supports an exact V2 scroll target.
- `packages/app/src/components/session/session-header.tsx`: current-family graph button, including narrow titlebars. `pages/layout.tsx` registers `session.graph` and exposes the graph in session management. `pages/home.tsx` exposes it in the home Recent Sessions / View All dialog. `components/dialog-recent-sessions.tsx` hosts that action.
- `components/dialog-fork.tsx`, `pages/session.tsx` and `pages/session/use-session-commands.tsx`: old message/slash fork entries now use the common form. Before-user branches still restore that user's input as a draft. Empty sessions and read-only consultations may open the form; the engine determines executable capabilities.
- `pages/session/timeline/message-timeline.tsx`: the actual flattened main timeline exposes an after-response action on a completed visible response. `packages/ui/src/components/{message-part,session-turn}.tsx` carries the same optional action for other SessionTurn consumers. No action is presented for a response still working.
- `packages/app/src/i18n/session-graph.ts` plus `i18n/{en,zh,zht}.ts` and UI `i18n/{en,zh,zht}.ts`: English, Simplified Chinese and Traditional Chinese strings; other locales use the established English fallback.
- `packages/app/src/context/session-graph{,-cache}.ts*`: retain the previous provider/cache. Subscription setup is untracked, and project admission timestamp-only updates are deduplicated. Actual project metadata changes still invalidate; streaming text/token/cost updates do not drive graph queries or topology layout.

## Persistence and Safety

The graph model uses only authorized DTO nodes/edges. Details fetch session metadata on demand, not transcript bodies. Chat content is fetched only for an explicit source-anchor inspection or fork preview. Deleted/restricted nodes retain their access state and cannot be opened or forked as live sessions.

`Persist.global("session.graph.views.v1")` keeps a bounded 24-entry viewport/selection/collapse registry, scoped by server URL, domain, directory, scope, focus and relation filters. Invalid numeric viewport values are rejected/clamped. Runtime cache keys additionally retain the prior provider's runtime identity/version protections. State/caption updates do not enter the layout signature.

`Persist.global("session.fork.requests.v1")` journals pending frozen request metadata before submission. It stores no reference-context text or credentials. Closing/reloading after a lost response reuses the same request ID and exact payload; it does not create a fresh request silently. Known preflight failures allow a new preview, operation failures expose their ID/state, and a remote unknown result cannot use the recoverable retry button. Explicit cancellation is separate from creating a branch. Pending unresolved requests are deliberately not evicted automatically.

Fork context isolation does not isolate disk files. This warning is shown before creation. There is no merge, multi-source fusion, lineage guessing, auto-worktree or change to recursive subagent deletion semantics in this step.

## Checks and Results

Commands below were run from `packages/app` unless another cwd is indicated. Development services use isolated HOME/XDG data; tests did not use production conversations or make external LLM calls.

```sh
bun run typecheck
bun test --preload ./happydom.ts ./src/components/session-graph/model.test.ts ./src/context/session-graph-cache.test.ts ./src/i18n/parity.test.ts
env PLAYWRIGHT_BASE_URL=http://127.0.0.1:4447 PLAYWRIGHT_SERVER_PORT=4197 PLAYWRIGHT_WORKERS=1 bunx playwright test e2e/session/session-graph.spec.ts --reporter=line
bun run test:unit
bunx tsc --noEmit -p e2e/tsconfig.json
bun run build
```

- App typecheck: exit 0, `/tmp/opencode-graph-ui-typecheck.log`. UI package `bun run typecheck`: exit 0 as well.
- Focused model/cache/i18n tests: exit 0, 20 pass, 0 fail; `/tmp/opencode-graph-ui-focused-final.log`. Includes deep/wide forests, multi-relation diamonds, cycle fallback, stable topology under status/title changes, viewport math, access-safe navigation, anchor semantics, unsafe ACP historical anchors and project timestamp admission-loop regression. The 1000-node pure-layout check was approximately 4 ms including assertions on this machine, not a browser or 10k-session performance guarantee.
- Final Playwright graph suite: exit 0, 10 pass in 25.5 s on the final successful run; `/tmp/opencode-graph-ui-e2e-final.log`. Covers actual A-B-C API forks, folding, viewport restoration, search, tab reuse, live context-seed creation/consent, narrow keyboard/details layout, ACP check-required explanations, lost response plus reload/idempotency, actual before-user creation and exact source inspection, the completed-assistant after anchor, bounded pagination/all kinds/dashed secondary edges, V2 anchor pages/unknown remote outcomes, and the home management entry.
- Fixture boundaries: the completed assistant display is a completed-response overview fixture; the initial user message is admitted with `noReply` and explicit fixture model `opencode/glm-4.7-free`. ACP capability checks do not initialize a real adapter. All-kinds/pagination and V2/unknown-operation response cases use metadata fixtures. These do not replace real ACP independent-context acceptance.
- Full app units: exit 1, 2300 pass / 1 fail / 11215 assertions across 279 files; `/tmp/opencode-graph-ui-all-unit-final.log`. The failure remains the previous step's untouched `components/prompt-input/slash-popover.test.ts:94` provider chip mismatch (`openai` versus `chatgpt`). No unrelated UI change was made to hide it.
- E2E TypeScript project: exit 2, `/tmp/opencode-graph-ui-e2e-typecheck-final.log`. Existing TS6307 include/composite omissions for testing modules and existing errors in selectors/session-review/session-tabs/prompt tests remain. The output has no diagnostics in the added `session-graph.spec.ts`; this is not reported as a passing whole-project E2E typecheck.
- Final app production build succeeded in 30.30 s in Kettu terminal `91d00533-263e-4cb8-b0be-7f56885c4c54`. Existing large-chunk warnings remain. This is a local web build, not an installer, release or publication.

Backend cwd `packages/opencode`:

```sh
bun test test/session/graph.test.ts test/server/httpapi-session-graph.test.ts test/session/fork.test.ts test/session/fork-acp.test.ts
```

Exit 0, 29 pass / 0 fail / 236 assertions; `/tmp/opencode-graph-ui-backend.log`. This step did not change the backend schema or generated SDK.

Repository `git diff --check` passed. The workflow explicitly requires committing this step on its existing branch; no branch switch, push or release is performed.

## Actual Browser and Electron Checks

Source backend: port 4197, Kettu terminal `16a3699c-824d-40ef-9c71-65f893f73ee3`. Frontend: port 4447, terminal `bb7d1aaf-e4c0-45f8-acdd-e9beb7859fc4`. Both remain running for the next step. All HOME/XDG paths are under `/tmp/opencode-graph-ui`; SQLite is `/tmp/opencode-graph-ui/data/opencode/opencode-local.db`. Backend startup uses the repository `packages/opencode/test/tool/fixtures/models-api.json`, `OPENCODE_DISABLE_MODELS_FETCH=true`, `OPENCODE_DISABLE_AUTOUPDATE=true`, and `OPENCODE_DISABLE_DEFAULT_PLUGINS=true`.

Kettu `browser_navigate` opened the actual source page with port 4197 forwarding and returned HTTP 200. The graph was checked at desktop 1280x900 and phone 390x844, including fit and graph/details switching. Actual fixture IDs:

- A: `ses_ffe5daba368d5ffeQfjHDohRlR` (deleted during validation).
- B: `ses_ffe5daba368c5ffeJFzYR0H8Yd` (archived during validation).
- C: `ses_ffe5daba368a4ffeuF6pUbODtO` (live).

After archiving B and deleting A, the API and actual graph still show three nodes/two fork edges, an untitled deleted source placeholder and a live C. The source path is `/private/tmp/opencode-graph-ui/project`. The short `/tmp` alias exposed an existing directory-provider route canonicalization blank page; navigating to the real directory worked. This unrelated path behavior was not rewritten here.

The already-running development Electron was identified at CDP 9222 / `http://localhost:5199/index.html` before use. Its effective keybind overrides were read. The renderer was temporarily navigated to the isolated final source UI on 4447, the family graph was opened, ancestors collapsed/expanded, and final zoom reached 1.2. Final CDP inspection returned 3 nodes, 2 fork edges, 1 deleted node and archived=true; screenshot `/tmp/opencode-graph-ui-electron-final.png`. The renderer was returned to its original 5199 page afterward. No installed OpenCode app was quit. No browser display lease API was called. This verifies source UI in the existing development Electron renderer, not a rebuilt native sidecar or a real ACP continuation.

Backend logs were read directly, including `/tmp/opencode-graph-ui/data/opencode/log/dev.log` graph-query/lifecycle records. Early failures were not counted as passes: initial wrong models fixture path caused provider errors; pinning the correct fixture fixed development startup. A noReply test initially omitted a model and produced ProviderNoProvidersError, fixed by the explicit fixture model. The actual graph first exposed a project timestamp invalidation loop, fixed with a regression test. The first after-response test exposed wiring only to the legacy SessionTurn, fixed by wiring the actual flattened row. A Home test initially used a full reload (which restores the previous session), fixed to use the actual Home action. Hot edits during one run invalidated Solid contexts; final runs use frozen code. The pagination fixture now pins project enumeration because real project changes legitimately restart a snapshot.

## Next-Step Risks and Work

1. Step 5 must rebuild the current sidecar before testing backend changes through a native development Electron launch. Reuse the already-running instance only when its sidecar is proven current; do not quit the installed app.
2. Run real configured ACP/advisor sessions through native agent-tail fork, unsupported native capability, explicit context-seed, first-prompt delivery uncertainty, restart/load and independent follow-up questions. The UI truthfully exposes negotiated-check-required and errors; protocol fixtures are not real adapter acceptance.
3. Record browser/Electron load, layout, interaction and streaming-update baselines at 100/500/1000 nodes, deep chains and broad families. Culling and topology-only memoization are implemented, but the pure-layout unit timing is not an end-to-end performance budget. Server scope clocks remain conservative and legitimate metadata changes may restart pagination.
4. Verify cross-server/domain changes, real remote workspaces and long-lived reconciliation. Global project switching is intentionally one namespace at a time; it does not merge server lineage.
5. Exact V2 source inspection is supported in the anchor dialog; a full V2 main conversation timeline remains existing application work. Legacy assistant opening targets its containing turn, with the exact message visible in the inspector.
6. Step 6 should independently review authorization of details/anchor requests, pending-request persistence and cancellation, graph event invalidation, accessible/virtualized keyboard behavior and the new flattened-row action. Independent review was not started inside this step.
