# Fork validation: round 4

2026-12-09. Baseline `ebc48e5df0` on the assigned Kettu branch; initial worktree
was clean. Outcome: **needs repair**, not acceptance of the complete feature.
The three round-4 review repairs passed their focused regressions, but real
Codex ACP activation is intermittent after an operation has returned `ready`.
No production implementation was changed to hide that failure.

## Blocking Finding

**P1: a ready native ACP fork can fail its first continuation with HTTP 500.**
Using the configured, installed Codex ACP **2.5.0**, SDK **0.21.0**, private
HOME/CODEX_HOME/config/database and newly created test conversations:

1. Create a Codex channel, send `ROOT_TOKEN=amber-73`, and receive actual `ACK`.
2. Request `acp-native`, `agent-tail`; repeat the same request ID and verify
   the same target and a different remote session ID from the source.
3. Send `SOURCE_ONLY=coral-29` to the source and receive actual `ACK`.
4. Immediately prompt the new branch. Two independently created branches
   failed here, despite successful fresh-process strict restoration during fork.

Observed server errors (read directly before restarting the owned backend):

```text
2026-12-08T20:03:04 err_61331151
2026-12-08T20:08:35 err_103b5388
ACP startup failed: RequestError: Invalid request: This Codex session is in use
by another Codex client (the Codex app, the CLI or an IDE extension).
Close the session there or quit that client, then try again.
```

The HTTP response was `UnknownError`, not an actionable typed busy response.
First failing target: `ses_ffe5da8bf7014ffeS77lj1hQ5y`, remote
`01a25740-98d2-7440-9383-fedc6eb352bf`. Second target:
`ses_ffe5da8ba625bffe2ZI2oupcyB`, remote
`01a25745-a4d8-7713-881f-9ca28c381506`; a subsequent scoped GET reported
`fork_3a13ded2-b00d-4d99-9b87-820134163871`, `status=ready`, `phase=ready`.
An explicit later prompt to that same second target succeeded with
`ROOT_TOKEN=amber-73 / SOURCE_ONLY=UNKNOWN`, without creating another fork or
changing its remote ID. A third complete creation/continuation/deletion case
passed, and its same remote identity survived a backend restart and actual
recall of both root and branch tokens. This is an intermittent lifecycle race,
not proof that Codex does not advertise native fork and not a universal failure.
A fourth complete creation/continuation/deletion run also passed. Overall:
**two failed and two passed creation runs**, plus the successful third run's
restart. The two passing later runs do not erase the earlier immediate failures.

Required repair: investigate lease/process teardown between the fresh restore
probe and the real channel activation (`src/session/fork-remote.ts`,
`src/agent-backend/acp-client.ts`, channel startup). Ensure `ready` supports an
immediate independent continuation, or expose an explicit recoverable activation
state without claiming it is ready. Root cause is **not established**; the
observations do not prove an orphaned process or a particular lease timeout.
Recognize Codex's structured `thread_active_writer` reason, rather than only
the current `/already open in another process/` wording, and preserve a useful
typed error. Do not fix this with silent new-session fallback, source-ID reuse,
an arbitrary sleep, automatic replay of an uncertain prompt, or quitting any
user client. Add a deterministic delayed-release/protocol regression and repeat
actual immediate continuation under normal and concurrent load, then revalidate
restart/identity/source deletion. Merely rerunning until green is insufficient.

Existing reproducible command, cwd `packages/opencode`:

```sh
FORK_TEST_ROOT=/private/tmp/opencode-fork-v4 FORK_TEST_REPORT=/private/tmp/opencode-fork-v4/live-codex-next.json FORK_TEST_URL=http://127.0.0.1:4192 bun script/validate-fork-live.ts codex
```

Evidence: `/tmp/fork-v4-codex.log`, `/tmp/fork-v4-codex-repeat.log`,
`/tmp/fork-v4-codex-delayed.log`, `/tmp/fork-v4-codex-red-final.log`,
`/tmp/fork-v4-restart-codex.log`. The historical `red-final` filename contains
a **passing** third run; it does not turn the first two runs green. Early raw
stack logs were overwritten on the first restart; the precise errors above
were inspected before that restart. The new supervisor now appends run markers
and logs so later restarts retain raw diagnostics. Original failing CLI logs
remain, including their HTTP reference IDs.
Fourth-run evidence: `/tmp/fork-v4-codex-fourth.log` and
`/private/tmp/opencode-fork-v4/live-codex-fourth.json`.

## Review Repairs And Regression Results

Read root and applicable package/test/app/E2E/desktop AGENTS, review artifact
`art_01M9B9WPTZ63TTF89909AFM4TW`, and all three round-4 handoffs. Verified:
in-flight list revocation generations and fresh regrant checks; durable handoff
exclusions; final authoritative pull/checked claim; verified journal-prefix
imports; scope/capability negotiation; EOF/silence reconnect behavior.

Backend cwd `packages/opencode`:

```sh
bun test --timeout 40000 test/session/graph.test.ts test/sync/graph-scope.test.ts test/storage/session-fork-migration.test.ts test/server/httpapi-session-graph.test.ts test/server/httpapi-sync.test.ts test/server/workspace-routing.test.ts test/session/fork.test.ts test/session/fork-acp.test.ts test/session/lineage.test.ts test/session/code-mode-state.test.ts test/session/instruction-state.test.ts test/session/messages-pagination.test.ts test/session/input.test.ts test/sync/index.test.ts test/v2/session-message-updater.test.ts test/server/httpapi-workspace.test.ts test/server/httpapi-workspace-routing.test.ts test/agent-backend/acp-client.test.ts test/session/channel.test.ts test/session/external.test.ts test/sync/lineage-reconciliation.test.ts test/sync/checkpoint-process.test.ts test/control-plane/workspace.test.ts test/storage/db-hardening.test.ts test/bus/bus-effect.test.ts test/server/httpapi-proxy-body.test.ts
bun run typecheck
bun run --conditions=browser script/validate-fork-sync.ts
```

- Backend: **310 pass / 1 existing skip / 0 fail / 3825 assertions**, 82.16 s,
  `/tmp/fork-v4-backend.log`. Includes twelve independent SQLite child phases,
  migration/legacy fixtures, v2 state, anchors, failures, scope and ownership.
- Backend/app/SDK/desktop typechecks passed; logs
  `/tmp/fork-v4-types-{backend,app,sdk,desktop}.log`. Final backend typecheck
  after harness edits: `/tmp/fork-v4-types-backend-final.log`.
- Two real HTTP/SQLite server processes: **SYNC_PASS**,
  `/tmp/fork-v4-sync.log`, root `/private/tmp/opencode-fork-sync-zujbNp`.
  Genuine detach, replica restart, retained local edits, rejected old grants,
  unrelated sessions/forks still reconciling, authority restart, deleted source,
  divergent return refused with both histories intact, verified 10+7 batch
  clean return preserving three local noReply user inputs. Both server logs
  were read. Expected fence/import-conflict rejections were not ignored. These
  are real persistence/network checks, not model reasoning or a third host.

App cwd `packages/app`:

```sh
bun test --preload ./happydom.ts src/context/global-sync/session-list-snapshot.test.ts src/context/global-sync/event-reducer.test.ts src/context/session-graph-cache.test.ts src/components/session-graph/fork-draft.test.ts src/components/session-graph/model.test.ts src/components/session-graph/scope.test.ts src/i18n/parity.test.ts
bun test --conditions=browser --preload ./happydom.ts ./test-browser/fork-journal.test.ts
bun test --preload ./happydom.ts ./src
bunx tsc --noEmit -p e2e/tsconfig.json
FORK_REVIEW_CONTROL=http://127.0.0.1:4599 PLAYWRIGHT_BASE_URL=http://127.0.0.1:4479 PLAYWRIGHT_SERVER_PORT=4199 PLAYWRIGHT_WORKERS=1 bunx playwright test e2e/session/session-graph.spec.ts e2e/session/session-graph-review.spec.ts e2e/session/session-graph-workspace.spec.ts e2e/session/session-fork-revocation.spec.ts --output=/tmp/fork-v4-e2e --reporter=line
FORK_REVIEW_CONTROL=http://127.0.0.1:4599 PLAYWRIGHT_BASE_URL=http://127.0.0.1:4479 PLAYWRIGHT_SERVER_PORT=4199 PLAYWRIGHT_WORKERS=1 bunx playwright test e2e/session/session-fork-revocation.spec.ts --repeat-each=3 --output=/tmp/fork-v4-revoke-repeat --reporter=line
```

- Focused units: **62 pass / 1578 assertions**; journal **1 pass / 7 assertions**.
  Logs `/tmp/fork-v4-app-focused.log`, `/tmp/fork-v4-journal.log`.
- Actual UI network ordering: **18 pass**, 39.3 s; tightened held-list case
  repeated three times: **3 pass**, 6.9 s. Logs `/tmp/fork-v4-e2e.log` and
  `/tmp/fork-v4-revoke-repeat.log`. Old-list completion and fresh recheck
  completion are separately observed. Private controller/synthetic model are
  fixtures, not actual provider or cross-host revocation claims.
- Full app: **2315 pass / 1 existing fail / 11328 assertions**, 19.05 s,
  `/tmp/fork-v4-app-all.log`. Untouched `slash-popover.test.ts:94` expects
  `openai`, receives `chatgpt`. E2E tsc exits 2 with existing include/composite
  and unrelated test errors, `/tmp/fork-v4-e2e-types.log`; no diagnostic names
  the revocation or graph test files. Not a green whole-repository claim.

## Actual Context, Desktop And Restart Checks

Prepared credentials privately using `prepare-fork-validation.ts`; only copied
authentication/configuration to isolated temporary paths, mode 0600. Never
printed or staged credentials. No production conversation was used or changed.

Rebuilt both Bun and Node sidecars before starting Electron: logs
`/tmp/fork-v4-build-{bun,node}.log`, **61 migrations**, Bun smoke version
`1.18.74-kettu-userslelouchappsopencodeopencode-acp-cha.202612081950`.
Frozen development-enabled frontend build passed in **17.50 s**, existing large
chunk warnings, `/tmp/fork-v4-build-web.log`. The generated models snapshot was
restored because it was solely this build's drift from an initially clean tree.

One supervisor terminal owns API4192, frozen web4472, development Electron5192,
CDP9222 and Node sidecar4292. Preflight refuses any already-listening port;
initially no dev Electron/9222 was running. It validates the API's isolated HOME
before proceeding. The fixture stack uses `FORK_REVIEW_NO_DESKTOP=1`, so it
cannot start a second Electron. At most **three reused terminals**, not a new
tab for every test. Installed OpenCode was never stopped or quit.

Commands, cwd `packages/opencode`, with
`FORK_TEST_ROOT=/private/tmp/opencode-fork-v4` and
`FORK_TEST_URL=http://127.0.0.1:4192`:

```sh
bun script/validate-fork-live.ts native
bun script/validate-fork-live.ts claude
bun script/validate-fork-live.ts native context-seed
bun run --conditions=browser script/validate-fork-import.ts
bun script/validate-fork-attachment.ts
FORK_LIVE_CONSULT=1 bun test test/session/fork-live-consult.test.ts
FORK_REPAIR_ROOT=/private/tmp/opencode-fork-v4 bun script/validate-fork-repair.ts live
FORK_REPAIR_ROOT=/private/tmp/opencode-fork-v4 bun script/validate-fork-repair.ts restore
```

Actual configured native model and Claude ACP **0.101.0** answered root tokens,
did not know source-only additions, learned their own branch tokens, and survived
source archive/deletion. Native explicit seed did likewise. Independent imported
Claude conversation was discovered/imported, forked to a new remote ID, replayed
its source prefix and excluded subsequent source additions. Attachment test
checked empty-before/exact-after, retained text-file content, independent answer
`plum-58`, transfer copy, move preserving ID and restricted source boundary.
Real Codex CLI consultation remained read-only while an independent seed branch
answered `jade-62`; **1 pass / 7 assertions**, not an ACP fork substitute.

Real empty ACP seeds for Codex/Claude explicitly return
`ACP_EMPTY_SESSION_UNRESTORABLE`, preserve target/remote IDs on retry, send no
probe prompt and support cancel. UI pressure suite separately confirms explicit
new native seed requires fresh preview and consent. No silent fallback.

Logs `/tmp/fork-v4-{native,claude,native-seed,import,attachment,consult,repair-live,repair-restore}.log`;
marker-only JSON reports in `/private/tmp/opencode-fork-v4/`. After stopping only
the owned stack, confirming its ports closed and restarting against the same
SQLite DB, actual native/Claude/native-seed recall passed with the same IDs.
Third successful Codex run also passed a second backend restart and actual
recall. Logs `/tmp/fork-v4-restart-{native,claude,seed,codex}.log`.

Actual Node-sidecar test, cwd repository root:

```sh
FORK_TEST_RENDERER=http://localhost:5192/ FORK_TEST_DIRECTORY=/private/tmp/opencode-fork-v4/electron-project FORK_TEST_CONFIG=/private/tmp/opencode-fork-v4/config/opencode/opencode.json FORK_TEST_SCREENSHOT=/tmp/fork-v4-electron.png bun packages/desktop/scripts/validate-session-fork.ts
```

Passed actual `silver-47` recall through rebuilt Node4292, CDP observed **2 nodes /
1 fork edge**; `/tmp/fork-v4-electron.log`, inspected screenshot
`/tmp/fork-v4-electron.png`. Read actual backend logs and effective keybind
overrides (`{}`) before using controls; no browser display lease operation.
Kettu browser opened actual4472 with HTTP200, inspected deleted-source/independent
branch graph at **1280x900** and graph/details switching at **390x844**, including
trusted local snapshot anchor and explicit seed admission. Screenshots were
inspected in the conversation. Node migration log after restart confirmed
`count=61`, `mode=bundled`, `path=:memory:` in the private onboarding profile.

## Performance

Real SQLite/API graphs, empty-message sessions, 3200 total nodes across six
isolated directories; seven sequential full metadata queries per shape/size.
No promise about 10k+, huge chat bodies or remote-host latency.

| Shape | Nodes | API Median / Max ms | UI First / Full ms | Zoom / Search ms | Rendered Nodes |
| --- | ---: | ---: | ---: | ---: | ---: |
| Wide | 100 | 31.0 / 32.6 | 946.8 / 1071.2 | 20.3 / 29.0 | 18 |
| Wide | 500 | 65.5 / 67.5 | 950.2 / 1576.0 | 19.6 / 37.5 | 18 |
| Wide | 1000 | 99.0 / 107.5 | 984.4 / 2240.1 | 23.0 / 40.4 | 18 |
| Deep | 100 | 27.4 / 30.9 | 965.2 / 1089.0 | 22.5 / 27.0 | 13 |
| Deep | 500 | 87.5 / 182.2 | 979.3 / 1614.4 | 19.0 / 30.6 | 13 |
| Deep | 1000 | 121.9 / 207.0 | 929.1 / 2223.9 | 23.9 / 31.2 | 13 |

API log `/tmp/fork-v4-performance.log`; UI **6 pass**, 13.4 s,
`/tmp/fork-v4-scale-e2e.log`, screenshots/measurement attachments
`/tmp/fork-v4-scale-e2e`. UI timing includes real network, pagination, layout,
culling and input actions, not just the pure layout function. Full means loaded
metadata, not rendering every offscreen node. Threshold/viewport dependent.

Commands with the same isolated API/UI:

```sh
FORK_GRAPH_PERF_ROOT=/private/tmp/opencode-fork-v4/scale bun script/validate-fork-performance.ts
cd ../app
FORK_GRAPH_PERF_MANIFEST=/private/tmp/opencode-fork-v4/scale/performance.json PLAYWRIGHT_BASE_URL=http://127.0.0.1:4472 PLAYWRIGHT_SERVER_PORT=4192 PLAYWRIGHT_WORKERS=1 bunx playwright test e2e/session/session-graph-performance.spec.ts --output=/tmp/fork-v4-scale-e2e --reporter=line
cd ../opencode
FORK_REPAIR_ROOT=/private/tmp/opencode-fork-v4 bun script/validate-fork-repair.ts fixture
FORK_REPAIR_ROOT=/private/tmp/opencode-fork-v4 PLAYWRIGHT_BASE_URL=http://127.0.0.1:4472 FORK_REPAIR_LIVE=1 FORK_PRESSURE_OUTPUT=/tmp/fork-v4-pressure-e2e bun script/validate-fork-pressure.ts
```

Continuous foreign-writer thousand-node reader plus real empty-ACP recovery UI,
each repeated twice: **4 pass**, 23.4 s; `/tmp/fork-v4-pressure.log` and
`/tmp/fork-v4-pressure-e2e`. Measured one reader first paint 2919 ms / full
4694 ms while writer progressed from 176 to 251 forks. Coordinator reported
`PRESSURE_CLEANUP`; its owned writer and runner were stopped.

## Handoff And Limits

Only validation harnesses changed: new owned live-stack supervisor, optional
fixture-desktop suppression, isolated per-run live report path and failure
target/operation diagnostics. No schema/API/SDK/product behavior changes.
Applicable checks and handoff are completed, but feature acceptance is blocked
by the ACP race above. The workflow must return to engine repair, not be
manually advanced to independent approval.

Long-history/message pagination, signed/tool/instruction state, v2-only graph,
subagent/consultation edges, uncertain seed admission and late-response safety
are covered by focused unit/protocol/UI fixtures; this round did not send a
huge provider history, exercise binary/image attachments, or validate every
installed ACP adapter. Pi/other adapters are not claimed tested this round.
Cross-host transports and 10k+ graphs remain unverified. No merge, arbitrary
rewiring, fabricated old lineage, recursive fork deletion or automatic disk-file
isolation was introduced. Exact source-delete, remote-ID and seed restrictions
remain intact. Credentials/full databases/raw provider traces must not be
included in evidence delivery.

Final cleanup: all three round-owned terminal tabs were closed. `lsof` found
no listeners on 4192/4472/5192/4292/9222 or fixture4199/4479/4299/4599. No
installed OpenCode/client process was terminated. Final backend typecheck and
`git diff --check` passed. Evidence delivery is
`/tmp/opencode-fork-v4-evidence.tar.gz`, selected unit/UI/build/marker logs,
per-run JSON and PNG screenshots only; no configuration, authentication,
database, browser trace or raw provider/server log is packaged. No push,
publication, branch switch or independent-review session was started here.
