# Unified Session Fork Graph: Validation Handoff

2026-12-08, workflow step 5. Outcome: **needs implementation fixes**, not acceptance.
Base implementation: `664e3e9bb2`. This step adds reproducible validation tools,
positive isolation tests, and three deliberately red regression cases. It does not
change production fork behavior, schema or SDK, nor start the independent review.
No branch switch, push, publication, or installed OpenCode termination occurred.
The workflow explicitly requires committing this step's files on its existing branch.

## Required Fixes Before Acceptance

1. **Input admission is not an actionable HTTP contract.** A failed fork target
   returns HTTP 500 from `POST /session/:id/message`; `prompt_async` returns 204
   before its detached computation discovers `FORK_NOT_READY`. The engine prevents
   execution, but the async caller is incorrectly told input was accepted and
   neither route supplies the structured fork conflict. Add an authorized,
   synchronous admission check before async acknowledgement, map fork errors into
   declared HTTP errors, and cover prompt/shell/command/queue entry points plus
   `SEED_DELIVERY_UNKNOWN`. Update generated SDK contracts if changed. Do not remove
   the engine-side checks or turn async errors into silent success.
   Reproduction: `test/server/httpapi-session-graph.test.ts`, tests named
   `failed fork input admission returns a declared conflict before accepting ...`.
   Expected 409 with `code=FORK_NOT_READY` and operation ID; observed 500 and 204.
   `/tmp/opencode-fork-validation-admission-red.log`: 3 pass, **2 fail**, 42 assertions.

2. **Unrelated project forks clear and starve graph readers.**
   `session-graph-cache.ts` invalidates every query in a server/domain for every
   `session.fork.*` event, aborts in-flight queries, and drops the existing page.
   During actual sequential fork creation in another isolated project, both the
   open Kettu graph and performance UI remained empty/loading; the latter timed
   out after 10 seconds. After the writer stopped, the same six UI scale cases
   passed. Add endpoint/scope-aware invalidation, coalescing and bounded progress
   without weakening authorization, deletion redaction or stale-response guards.
   Review the server's database-wide graph clock and stale-cursor behavior as part
   of the fix. The new cache regression supplies explicit `project-a` scope and a
   changed fork with both endpoints in `project-b`: the old page disappears.
   `/tmp/opencode-fork-validation-cache-red.log`: 7 pass, **1 fail**, 34 assertions.

3. **Real ACP empty-session recovery limitation must be exposed precisely.**
   Codex 2.5.0 and Claude ACP 0.101.0 both advertise fork/load and genuinely pass
   native fork/restart/continuation. But `context-seed -> same ACP` calls
   `session/new`, stops that process before any prompt, then cannot load the empty
   ID in a fresh process. Codex returns `RequestError: Internal error`; Claude
   returns `AcpSessionNotFound: Resource not found`. Both remain failed at
   `remote-known`, surfaced as generic `FORK_FAILED`. Explicit retry retains the
   same local and remote IDs but fails again; cancellation works. This is not a
   passing ACP seed path. Distinguish this capability/restoration failure and
   expose an explicit native-target seed alternative; do not send probe prompts,
   silently switch strategy, reuse a source ID or blindly issue another new.
   If an adapter-specific persistent empty-session solution is attempted, validate
   it against the locked SDK and a fresh process before claiming support.

The first two issues have committed red tests, intentionally not skipped or
rewritten to assert the incorrect behavior. They are the reason for the workflow
return to implementation rather than advancing to independent review.

## Actual Isolation And Recovery Evidence

All live HTTP tests use `127.0.0.1:4196`, rebuilt Bun sidecar version
`1.18.74-kettu-userslelouchappsopencodeopencode-acp-cha.202612080711`.
HOME/XDG/config/SQLite and adapter transcripts are under
`/private/tmp/opencode-fork-validation`. Credentials were read from the user's
configuration for authorized real calls and copied only to private local test
files (0600); they are not printed, committed, or included in the evidence archive.
No production conversation was used as a test source or modified.

Actual model replies, not `noReply` or transcript injection, established:

| Path                                       | Checked Result                                                                                                                                                               |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Native history copy                        | Branch recalled `ROOT_TOKEN=amber-73`, reported later source-only token as UNKNOWN, learned its own `BRANCH_ONLY=indigo-81`, survived source archive/delete                  |
| Codex ACP native fork                      | Different remote ID; same isolation questions passed; backend restart loaded that exact ID and recalled both branch values                                                   |
| Claude ACP native fork                     | Different remote ID; same isolation questions passed; backend restart loaded that exact ID and recalled both branch values                                                   |
| Native context-seed                        | Confirmed preview, actual first question, independent continuation, source archive/delete and backend restart all passed                                                     |
| ACP source -> explicit native seed         | Actual Codex source snapshot, explicit strategy/target, actual native reply recalled source prefix but not subsequent source-only value                                      |
| Real Codex CLI consultation -> native seed | Actual read-only consultation tool produced a projection; independent branch recalled `CONSULT_TOKEN=jade-62`; original projection messages were byte-for-byte unchanged     |
| Transfer copy + move                       | Independent copy got a new ID, move preserved that ID, subsequent real answer recalled prefix/branch values; source survived and cross-project graph endpoint was restricted |
| Failed ACP seed retry/cancel               | Same target/remote identity on retry, no second new; cancel succeeded; input was blocked, although its HTTP error is defective as described above                            |

Live branch IDs retained for inspection:

- Native copy: `ses_ffe5dab7dbaefffeRJ2Z9IersS`.
- Codex native: `ses_ffe5dab7d92f1ffeANJGWgg6PP`.
- Claude native: `ses_ffe5dab7d9329ffe3w9sumPAEe`.
- Native seed: `ses_ffe5dab7a7390ffeaD3FzDcn4s`.
- Codex source -> native seed: `ses_ffe5dab771721ffeOsJOwuMcSh`.
- Transferred copy after move: `ses_ffe5dab709ebeffeR32FCrBzrZ`.
- Real consultation test used source `ses_external_7fbad1f7fffd69628fd3f9b5f4438af6`
  and branch `ses_ffe5dab6bb6cdffeLTzhLibtGN` in the test runner's temporary DB,
  automatically cleaned by its fixture. Its transcript evidence is in the log.

Real initialize probes: Codex 2.5.0 and Claude 0.101.0 advertise `fork={}` and
`loadSession=true`; Pi 0.0.34 advertises load/list/delete but **no fork**. Pi's
isolated `session/new`/channel-options then fails authentication (HTTP 400,
`Authentication is required for pi`). No Pi prompt or successful Pi-native fork
is claimed. Unsupported/missing/null/method-missing/collision/disconnect/load-absent
cases are additionally exercised by explicitly labeled subprocess fixtures.

The new real-consult test is opt-in and never contacts a provider by default.
Early harness runs lacked InstanceStore, then SessionHistory layers; final run
uses both and passes 1 test / 7 assertions in 14.47 s. Early live transfer attempted
an internal-only project; using the real `/project/open` registration fixed the
harness, not production code. Do not classify these harness errors as product bugs.

## Commands And Results

Run package commands from the stated package, never `bun test` at repository root.

Backend (`packages/opencode`), before adding the two intentional HTTP red cases:

```sh
bun test test/session/graph.test.ts test/sync/graph-scope.test.ts test/storage/session-fork-migration.test.ts test/server/httpapi-session-graph.test.ts test/server/httpapi-sync.test.ts test/server/workspace-routing.test.ts test/session/fork.test.ts test/session/fork-acp.test.ts test/session/lineage.test.ts test/session/code-mode-state.test.ts test/session/instruction-state.test.ts test/session/messages-pagination.test.ts test/session/input.test.ts test/sync/index.test.ts test/v2/session-message-updater.test.ts test/server/httpapi-workspace.test.ts test/server/httpapi-workspace-routing.test.ts test/agent-backend/acp-client.test.ts test/session/channel.test.ts test/session/external.test.ts
```

227 pass / 1 existing skip / 0 fail / 913 assertions, 28.63 s:
`/tmp/opencode-fork-validation-backend-final.log`. The new positive tests cover
150 completed turns, exact before/after prefixes (150/152 messages), inline
attachment bytes, opaque reasoning-signature metadata retention, all copied IDs
being independent, explicit seed omission preview and source deletion. Signature
retention is a synthetic field test, not a real Anthropic signed-history call.
The ACP first-question subprocess now exits after receiving the actual combined
seed input; delivery stays unknown and a second send adds no messages.

```sh
bun test test/server/httpapi-session-graph.test.ts
bun test test/server/httpapi-session.test.ts test/server/external-session.test.ts
FORK_LIVE_CONSULT=1 bun test test/session/fork-live-consult.test.ts
```

- Graph HTTP after red cases: 3 pass / 2 expected failures, admission log above.
- Full compatibility pair: 24 pass / 2 fail / 180 assertions; unchanged missing
  abort and revert-boundary assertions previously documented by steps 2-4.
  `/tmp/opencode-fork-validation-http-all.log`. This step did not re-prove the old
  baseline and does not count that command as passing.
- Real consultation: 1 pass / 0 fail / 7 assertions;
  `/tmp/opencode-fork-validation-live-consult-complete.log`.

App (`packages/app`):

```sh
bun test --preload ./happydom.ts ./src/components/session-graph/model.test.ts ./src/context/session-graph-cache.test.ts ./src/i18n/parity.test.ts
bun test --preload ./happydom.ts ./src/context/session-graph-cache.test.ts
bun run test:unit
PLAYWRIGHT_BASE_URL=http://127.0.0.1:4447 PLAYWRIGHT_SERVER_PORT=4197 PLAYWRIGHT_WORKERS=1 bunx playwright test e2e/session/session-graph.spec.ts --reporter=line
FORK_GRAPH_PERF_MANIFEST=/private/tmp/opencode-fork-validation/performance.json PLAYWRIGHT_BASE_URL=http://127.0.0.1:4446 PLAYWRIGHT_SERVER_PORT=4196 PLAYWRIGHT_WORKERS=1 bunx playwright test e2e/session/session-graph-performance.spec.ts --reporter=line
bunx tsc --noEmit -p e2e/tsconfig.json
```

- Original focused model/cache/i18n: 20 pass / 0 fail / 1365 assertions, before
  adding the deliberate cache red case; `/tmp/opencode-fork-validation-app-focused.log`.
- Cache with new regression: 7 pass / 1 expected fail; cache red log above.
- Full units before that red case: 2300 pass / 1 fail / 11215 assertions. Existing
  untouched slash-popover advisor/provider chip mismatch remains;
  `/tmp/opencode-fork-validation-app-all.log`. Current all-unit run will also
  include the new red cache regression until implementation fixes it.
- Existing graph E2E: 10 pass, 26.5 s; `/tmp/opencode-fork-validation-e2e.log`.
- New real-metadata scale E2E: 6 pass, 26.1 s;
  `/tmp/opencode-fork-validation-perf-ui-final.log`. No graph responses mocked.
- E2E whole-project typecheck still exits 2 with existing include/composite,
  selectors/review/tabs/prompt errors; no diagnostic in the added performance
  spec. `/tmp/opencode-fork-validation-e2e-types.log`.
- Backend, app, UI and desktop package typechecks passed. Last backend/app/desktop
  logs are `/tmp/opencode-fork-validation-types-*-last.log`.
- Prettier and `git diff --check` checked; only this step's generated model
  snapshot drift from build was restored. No pre-existing user changes existed.

## Real Graph Performance

`script/validate-fork-performance.ts` made each relationship through the actual
fork HTTP API, not direct DB inserts or title inference. Six separate isolated
projects contain 100/500/1000 nodes, width N-1 or a chain of depth N-1. Each API
sample includes seven full 1000-limit metadata queries and JSON decoding. These
are observations on this machine, not a release SLO or a 10k-session guarantee.

| Shape / Nodes | API Median / Max ms | Create Fixture s | Browser First / Full ms | Zoom / Search ms | Rendered Cards |
| ------------- | ------------------- | ---------------- | ----------------------- | ---------------- | -------------- |
| Wide 100      | 21.5 / 72.7         | 4.5              | 1942.7 / 2325.8         | 25.3 / 29.7      | 17             |
| Wide 500      | 50.1 / 133.0        | 27.9             | 1923.0 / 3102.5         | 21.9 / 37.4      | 17             |
| Wide 1000     | 77.9 / 332.4        | 100.6            | 2931.5 / 4712.9         | 23.8 / 47.2      | 17             |
| Deep 100      | 38.9 / 253.4        | 13.4             | 1934.3 / 2060.6         | 20.4 / 32.0      | 13             |
| Deep 500      | 85.5 / 411.0        | 84.6             | 1923.5 / 2826.8         | 26.8 / 31.8      | 13             |
| Deep 1000     | 107.4 / 677.8       | 244.7            | 1923.1 / 3199.3         | 23.5 / 35.7      | 13             |

Browser first/full times include Playwright click/assertion overhead, initial
metadata admission and user-driven 100-node pagination, not just layout CPU.
Zoom/search use actual controls and assertions, not animation-frame GPU profiling.
Raw samples: `/private/tmp/opencode-fork-validation/performance.json` and
`/tmp/opencode-fork-validation-performance.log`. Browser screenshots are under
`packages/app/e2e/test-results/session-session-graph-perf-*/graph-*.png`.
Creation slows substantially with total database population; optimize/measure
larger deployments separately. Continuous unrelated creation is **not** accepted
as passing: it reproduced required fix 2. Initial UI runs also had a missing test
probe initialization, corrected before the final stable run; early logs retained.

## Rebuilt Electron And Kettu Browser

Verified the existing dev PID 65307 and supervisor 64148 using process commands
before terminating only those development processes. Neither `/Applications/OpenCode.app`
nor an installed application PID was targeted. Built both actual sidecar forms:

```sh
# packages/opencode
bun run script/build.ts --single --skip-install --skip-embed-web-ui
bun run script/build-node.ts
```

Both succeeded, loading 58 migrations. Binary smoke version passed. Electron now
embeds the rebuilt Node sidecar (version suffix `202612080713`), not stale source.
The worktree has no installed Electron executable, so the verified existing
Electron 41.2.1 executable was selected via `ELECTRON_EXEC_PATH`, without installing,
publishing or modifying it. Logs: `/tmp/opencode-fork-validation-build.log`,
`build-node.log`, `electron-retry.log` with the same validation prefix.

Current dev renderer: `http://localhost:5196/index.html`, CDP 9222, sidecar 4296.
Its main process retains the existing dev desktop profile, but the sidecar logs
prove its DB is `/private/tmp/opencode-fork-validation/data/opencode/opencode.db`.
Persisted desktop UI/project caches are not an isolation proof; API source IDs
were always freshly created against the isolated sidecar. Effective keybind
overrides were read; no default shortcut was assumed. No display lease API called.

`packages/desktop/scripts/validate-session-fork.ts` explicitly selects renderer
5196, not an agent-browser target also present on 9222. It sent real messages via
the native sidecar, forked, verified answer `silver-47`, and inspected the actual
Solid graph (2 nodes / 1 fork edge). Screenshot:
`/tmp/opencode-fork-validation-electron.png`. Evidence:
`/tmp/opencode-fork-validation-electron-acceptance-final.log`. The native renderer
uses MemoryRouter: the harness sets its documented last-active URL then reloads
index.html, instead of treating a browser pathname as its route. Initial harness
target-selection/path attempts failed and were not counted as UI acceptance.

Kettu `browser_navigate` opened actual 4446 with API 4196 forwarding, HTTP 200.
The actual Claude branch showed its pre/post-restart answers and source-deletion
placeholder. Graph inspection: 2 nodes / 1 edge / 1 deleted source. Desktop and
390x844 phone graph/details switching and scrolling were inspected, with an inline
phone screenshot. No page implementation was changed in this step.

The own validation services remain available: backend restart terminal
`dcb3b4b0-6573-44d8-bdcf-009807726b9c`, web terminal
`3c044e56-7fbd-45e3-8787-1aad44428ad4`, Electron terminal
`5d8ccafb-4c73-47aa-9dd2-02b84fac9204`. Existing 4197/4447 from step 4 were reused
for its original E2E, not stopped. Read backend logs directly at
`/tmp/opencode-fork-validation-sidecar.log`, `restart.log` and
`/private/tmp/opencode-fork-validation/data/opencode/log/2026-12-08T071923.log`.
Observed auxiliary share-subscriber ProviderModelNotFound warnings for external
model IDs and unsupported `_auth/status_update` notifications did not prevent
verified replies; these are retained, not presented as a clean error-free log.

## Reproduction Tools And Remaining Coverage

New backend scripts: `prepare-fork-validation.ts`, `validate-fork-adapters.ts`,
`validate-fork-live.ts`, `validate-fork-operations.ts`,
`validate-fork-performance.ts`. The prepare script is intentionally constrained to
an isolated `/private/tmp` root; it copies private config/auth without printing
them. The live scripts send real, potentially billed provider requests and retain
their isolated sessions; run deliberately, not in ordinary unit CI.

```sh
# packages/opencode; private setup, never package its generated config/auth
bun script/prepare-fork-validation.ts /private/tmp/opencode-fork-validation /Users/lelouch
bun run --conditions=browser script/validate-fork-adapters.ts /Users/lelouch/.config/opencode/opencode.jsonc /private/tmp/opencode-fork-validation/project
bun script/validate-fork-live.ts native
bun script/validate-fork-live.ts codex
bun script/validate-fork-live.ts claude
bun script/validate-fork-live.ts native context-seed
bun script/validate-fork-live.ts codex context-seed --native-target
# after restarting only the isolated backend:
bun script/validate-fork-live.ts codex --resume
bun script/validate-fork-live.ts claude --resume
bun script/validate-fork-live.ts native context-seed --resume
bun script/validate-fork-operations.ts
bun script/validate-fork-performance.ts
# root, development renderer only:
bun packages/desktop/scripts/validate-session-fork.ts
```

Unverified, not silently accepted: two real remote workspace servers with long-lived
reconciliation; authenticated Pi creation/continuation; real imported non-channel
ACP discovery -> import -> fork UI; real vendor-specific signed tool/reasoning
history across native providers; real attachment LLM consumption (copy/omission
semantics tested, not every model modality); 10k+ sessions and long GPU/frame
profiling. Grouped sync/scope authorization, import fixtures, V2 histories,
subagent deletion, before/after, migration, unknown remote outcome and first-send
uncertainty are automated/fixture coverage, not substitutes for these real paths.

Repair the committed red tests and real failure UX first, rerun this matrix, and
let Kettu return to validation. The independent review belongs to workflow step 6
after acceptance; it was not started here.
