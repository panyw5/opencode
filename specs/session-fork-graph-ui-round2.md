# Session Graph UI: Round 2 Handoff

2026-12-08. Workflow step 4, round 2. This supplements
`session-fork-graph-ui-handoff.md` and resolves the explicit-workspace UI gap in
`session-fork-graph-api-round2.md`. It preserves the intervening engine/sync fixes
through `9374b80712`. No merge, guessed old lineage, arbitrary reconnection,
parentID-based fork lineage or automatic disk isolation was introduced.

## Changes

- `packages/app/src/components/session-graph/scope.ts` and `scope.test.ts` define
  trusted endpoint directory/workspace scopes and workspace-separated view and
  pending-request identities. Existing local journal keys remain compatible.
  An old unscoped pending request blocks creation in a remote workspace rather
  than being silently discarded, reassigned or retried against a guessed scope.
- `components/session-graph/dialog.tsx` passes explicit workspace/directory on
  graph, details, operation/retry/cancel and anchor actions. The current-session
  wrapper first reads authorized session metadata, then mounts the explicitly
  scoped graph; the backend does not infer graph scope from a focus ID. Workspace
  discovery uses the control-plane project catalog, including authoritative
  project ID for remote directories. Local/workspace switching resets focus and
  isolates cached pages, viewports and selection. Async select options preserve
  their actual selected state. Async operation clients are captured before await.
- `components/session-graph/fork-dialog.tsx` scopes source/capabilities/preview/
  create/operation/retry/cancel and target-get requests explicitly in query params,
  not only client headers. Journals are workspace-separated. The existing
  native-copy context-seed alternative remains intact; there is no fallback.
- `components/session-graph/anchor-dialog.tsx` scopes both legacy and paged V2
  anchor reads and further forks. `components/dialog-fork.tsx` reads fresh owner
  metadata for old message/slash entries and restores before-user drafts using
  the actual target directory. Loading/error/retry are visible and localized.
- `components/session/session-header.tsx`, `pages/layout.tsx` and
  `components/dialog-recent-sessions.tsx` use the current-session wrapper for
  family and current-project management entries; Home remains a global entry.
  `pages/session/use-session-commands.tsx` fixes the misplaced round-1 enablement:
  fork is enabled for empty/read-only source sessions; compact retains its old
  external/no-message restrictions. `i18n/session-graph.ts` adds en/zh/zht scope
  and unresolved-request text, using existing fallbacks elsewhere.
- `packages/opencode/src/server/routes/instance/httpapi/middleware/proxy.ts`
  fixes a blocker found by the real controller UI: Node IncomingMessage bodies
  were discarded by Web-Request-only forwarding (preview received undefined;
  create lost title/options). Forward the canonical Effect request stream, retain
  bodyless content-type behavior, and log safe method/path/transport/length only.
  `test/server/httpapi-proxy-body.test.ts` uses real NodeHttpServer listeners and
  testEffect to cover exact JSON POST/PATCH/PUT, binary, Web and empty bodies.
- `packages/app/e2e/actions.ts` adds graph-header metadata readiness, independent
  of the unrelated model-driver initialization. The original graph suite retains
  its business assertions and uses that helper. New workspace fixture and live
  controller suites are in `e2e/session/session-graph-workspace{,-live}.spec.ts`.

## Final Checks After Restart

App cwd `packages/app`:

```sh
bun run typecheck
bun test --preload ./happydom.ts ./src/components/session-graph/scope.test.ts ./src/components/session-graph/model.test.ts ./src/context/session-graph-cache.test.ts ./src/i18n/parity.test.ts
VITE_OPENCODE_SERVER_HOST=127.0.0.1 VITE_OPENCODE_SERVER_PORT=4208 bun run build
PLAYWRIGHT_BASE_URL=http://127.0.0.1:4463 PLAYWRIGHT_SERVER_PORT=4208 PLAYWRIGHT_WORKERS=1 bun run test:e2e e2e/session/session-graph.spec.ts e2e/session/session-graph-workspace.spec.ts
FORK_GRAPH_WORKSPACE_MANIFEST=/private/tmp/opencode-fork-sync-wV1SzI/result.json PLAYWRIGHT_BASE_URL=http://127.0.0.1:4463 PLAYWRIGHT_SERVER_PORT=52658 PLAYWRIGHT_WORKERS=1 bun run test:e2e e2e/session/session-graph-workspace-live.spec.ts
```

- Typecheck exit 0; focused tests 28 pass / 0 fail / 1410 assertions.
  Logs `/tmp/fork-ui-resume-{typecheck,unit}.log`.
- Ordinary production build exit 0, 25.83 s; large chunk warnings remain.
  `/tmp/fork-ui-resume-build.log`. Production intentionally uses page-origin
  backend, so plain preview against an independent API port failed with HTML
  responses. This was test setup, not a scope fix. No product behavior was changed.
- Final Playwright uses optimized frozen development-flag bundles to avoid Vite
  HMR/module-fetch instability and preserve the development API port/test hooks:
  `VITE_OPENCODE_SERVER_HOST=127.0.0.1 VITE_OPENCODE_SERVER_PORT=4208 bun -e
'import {build} from "vite"; await build({define:{"import.meta.env.DEV":"true"}})'`.
  Build 19.93 s; preview via `bun run serve -- --host 127.0.0.1 --port 4463 --strictPort`.
  Original + scoped fixture suite: 11 pass in 20.8 s, exit 0,
  `/tmp/fork-ui-resume-e2e-frozen.log`.
- Rebuild the same frozen development bundle with port 52658 for the live test
  and final browser checks (24.22 s). Live test: 1 pass in 5.8 s, exit 0;
  `/tmp/fork-ui-resume-live-final.log`. No route mocks. Omitted workspace returns
  409, explicit workspace succeeds; 5 sessions, 21 scoped requests. Actual native
  empty fork, noReply source marker and independent before-anchor branch, exact
  source inspection and another branch, deliberately unavailable ACP target
  reports ADAPTER_UNAVAILABLE and cancels while other branches remain ready.
  This is not a real ACP negotiation/continuation or paid model call.

Backend cwd `packages/opencode`:

```sh
bun run typecheck
bun test --timeout 30000 test/server/httpapi-proxy-body.test.ts test/server/httpapi-workspace-routing.test.ts test/server/httpapi-workspace.test.ts test/session/graph.test.ts test/sync/lineage-reconciliation.test.ts test/sync/graph-scope.test.ts test/server/httpapi-session-graph.test.ts test/server/httpapi-sync.test.ts test/session/fork.test.ts test/session/fork-acp.test.ts test/session/lineage.test.ts test/storage/db-hardening.test.ts
FORK_SYNC_KEEP=1 FORK_SYNC_AUTHORITY_PORT=4208 FORK_SYNC_REPLICA_PORT=52658 bun run --conditions=browser script/validate-fork-sync.ts
```

- Backend typecheck exit 0. Twelve-file regression exit 0, 78 pass / 1 existing
  skip / 0 fail / 548 assertions, 23.24 s; `/tmp/fork-ui-resume-backend.log`.
- Real dual-service SYNC_PASS: streamed changes, offline create/archive/delete,
  authority restart/reconnect, post-restart delta, online source tombstone and
  isolated relay. Root `/private/tmp/opencode-fork-sync-wV1SzI`, authority 4208,
  controller 52658, workspace `wrk_fork_sync_fixture`, project under `root/project`.
  Four nodes / three edges / two deleted sources; branch
  `ses_ffe5daa7b0e0affes14eyoUkiB` survives. Manifest `root/result.json`;
  `/tmp/fork-ui-resume-sync.log`. Both isolated services remain available.
- Read authority/replica logs directly. Temporary reconnect transport errors were
  observed during intentional authority restart; final reconciliation succeeded.
  Logs also contain an existing Bun directory-mismatch diagnostic without test
  failure; it is not silently described as a clean log.
- Prettier checks on changed TS/TSX and `git diff --check` exit 0.

## Actual Browser and Electron

Kettu `browser_navigate` reopened the final 4463 UI with API ports forwarded,
HTTP 200. Current family uses workspace `wrk_fork_sync_fixture`, four nodes and
three solid fork edges, including two deleted sources; capabilities, source
precision and ready operation are visible. The original suite checks 390x844
keyboard/details layout and viewport restoration. Earlier this round, the actual
Kettu narrow viewport and local/workspace isolation were also inspected.

After restart, checked running processes first: installed OpenCode was running,
no dev CDP endpoint. `SKIP_REMOTE_WEB=1 ... bun run --cwd packages/desktop dev`
rebuilt the current native sidecar and Node bundle but failed at runtime discovery
(`Electron uninstall`). Extracted the existing Electron 41.2.1 cache to
`/tmp/opencode-graph-ui-electron-runtime`, then launched electron-vite with
`ELECTRON_EXEC_PATH=/tmp/opencode-graph-ui-electron-runtime/Electron.app/Contents/MacOS/Electron`,
`OPENCODE_RENDERER_PORT=5198`, `OPENCODE_CDP_PORT=9222`. No package install or release.
Build-generated models snapshot changes were restored; not included in commit.

Read effective dev keybind overrides. CDP target
`334A5DC9264656219F4D8A56F01A7A03` initially at `http://localhost:5198/index.html`.
Rebuilt sidecar 58115 created an independent native source/branch in the temporary
project and returned two nodes/one edge. IDs:
`ses_ffe5daa759c11ffeL3OmnnxqE1` / `ses_ffe5daa7598b9ffeMMm3z0fQbq`.
The initial probe with invalid anchor kind failed validation; corrected probe
used supported default end-of-local-snapshot, not a weakened endpoint.
Temporarily opened final 4463 controller UI in dev renderer, activated the graph
header, inspected four nodes/three fork edges/explicit workspace and viewed
`/tmp/fork-ui-resume-electron-final.png`. Returned renderer to original 5198 page.
No installed app quit, browser display acquire/update/release or credentials output.

## Remaining Risks and Boundaries

- Before restart, full app units were 2308 pass / 1 fail / 11260 assertions:
  untouched `components/prompt-input/slash-popover.test.ts:94` openai/chatgpt
  mismatch already recorded by prior steps. Whole E2E tsc still has old TS6307
  include/composite and old test errors; no new scope/workspace-file diagnostics.
  Those complete runs are historical observations, not newly rerun full suites.
  Old temporary evidence was lost during restart; final focused logs above exist.
- Earlier source-Vite runs intermittently failed importing session.tsx or waiting
  for unrelated model hooks. Final frozen development runs passed; this does not
  claim ordinary dev-server HMR stability or production E2E acceptance.
- Step 5 still owns real configured ACP/advisor native negotiation, independent
  model continuation, restart/load and context-seed first-delivery uncertainty,
  plus browser/Electron 100/500/1000 and deep/wide streaming performance baselines.
  Real controller scope routing is now checked; no simulated adapter is called real.
- Step 6 owns independent review, including scope authorization, old pending
  journals, proxy streaming/bodyless cancellation and UI async lifecycle races.
  Exact V2 anchor inspection is supported, not a new main V2 conversation renderer.
- No installer/store build was produced. Local dev runtime and temporary logs are
  validation aids, not release deliverables. No branch switch, push or publication.
