# Fork engine repair: round 2 handoff

2026-12-08. Returned from workflow validation commit `5d0db8d02c`.
This step fixes the returned defects and hands them back for workflow validation;
it does not start independent review, switch branches, push or publish.

## Changes Against The Return

1. **Synchronous, authorized input admission.**
   `packages/opencode/src/server/routes/instance/httpapi/handlers/session.ts`
   checks the routed session scope and regular-session authorization before the
   non-mutating `SessionLineage.assertInput` preflight. Message and prompt_async
   check ready state and seed delivery _before_ locale capture, detached work or
   204 acknowledgement. Shell, command, flush/queue, init, summarize and Math
   worker inbox admission also preflight. Existing execution/runner/inbox gates
   remain in place for changes after acknowledgement. Fork defects on synchronous
   prompt/shell/command execution are mapped to declared errors rather than 500.
   Preparing/failed targets return 409 `FORK_NOT_READY`; uncertain first delivery
   returns `SEED_DELIVERY_UNKNOWN`; non-message admission of an unconsumed seed
   returns `SEED_FIRST_MESSAGE_REQUIRED`. Every such conflict carries forkID.
   No user input or shell/tool action is materialized by the preflight.

   `groups/session.ts` declares `SessionForkError` on these endpoints. The SDK was
   regenerated using its actual build script; `packages/sdk/js/src/v2/gen/types.gen.ts`
   contains the 409 contracts (combined with SessionBusyError where applicable).

2. **Scoped, progressive graph reconciliation.**
   `packages/app/src/context/session-graph-cache.ts` matches both fork endpoints,
   cached prior endpoint positions, project/location/directory/workspace and known
   node/edge IDs within a server/domain identity. `session-graph.tsx` forwards the
   SSE routing directory. Unknown scope information stays conservative.
   Ordinary metadata/fork updates coalesce and retain the last safe page. They
   never cancel an in-flight read: that complete snapshot can publish and a
   dirty revision schedules one follow-up. Deletion, scope relocation,
   reconnect/sequence gaps still redact, increment generation and abort old
   responses; late results cannot restore removed data. Fetch errors remain
   visible rather than being retried indefinitely by ordinary event traffic.

   Live testing exposed an additional cause: unlogged legacy aggregates repeat
   sequence 0. Equal sequence numbers are duplicates, not gaps. Genuine missing
   or reordered events still reconcile, with remembered session scope instead
   of clearing unrelated graphs. SDK thrown errors wrap their body in
   `Error.cause.body`; both cursor errors and fork failure parsing now unwrap it.
   This also restores forkID polling and failure actions in the real form.

   `packages/opencode/src/session/graph.ts` replaces the database-wide clock in
   cursor versions with a transaction-consistent scoped metadata/access/incident
   edge fingerprint. Restricted endpoint content is never selected. Foreign
   writes/statuses cannot expire an authorized cursor; a boundary move still
   expires it and redacts the old endpoint. The old clock table is retained only
   for diagnostic/backward schema compatibility, not cursor validity.
   Materialized allowed/edge sets and separate indexed incoming/outgoing equality
   traversals replace repeated OR scans. A generated migration adds source and
   target project/workspace expression indexes:
   `packages/opencode/migration/20261208083701_session_fork_scope_indexes/`
   (`migration.sql`, `snapshot.json`). `graph-scope.ts` uses fixed literal JSON
   paths so SQLite actually selects these indexes; EXPLAIN regressions verify
   both. No title inference, FK/cascade change or lineage reconnect was added.

3. **Precise ACP empty-session failure and explicit alternative.**
   `fork-remote.ts` tests fresh-process strict load separately from model/mode
   selection. Failure to reload a new empty seed session is
   `ACP_EMPTY_SESSION_UNRESTORABLE`; failure to reload a native remote fork is
   `ACP_RESTORE_FAILED`. The safe, actionable domain message is persisted and
   returned by `fork.ts`, not replaced by generic FORK_FAILED. Model/mode errors
   are not mislabeled as empty-session persistence failures.
   No probe prompt, new fallback ID or silent strategy/backend change occurs.
   Explicit retry loads the same stored ID; the failed operation remains gated.
   The fork form shows the restoration limitation and an explicit native-context
   alternative. Clicking it preserves the old server operation, clears only the
   form's frozen request, chooses a new native seed request and requires a fresh
   preview and unchecked consent. English, Chinese and Traditional Chinese text
   is included. No global advisor-name capability blacklist was invented.

## Tests And Results

The original two HTTP red cases and the explicit project-a/project-b cache red
case are preserved, not skipped or rewritten to accept their old behavior.
Before-fix reproductions: `/tmp/opencode-fork-r2-admission-before.log` and
`/tmp/opencode-fork-r2-cache-before.log`. All three pass after repair.
Additional tests cover all admission states/routes, omission/unknown delivery,
cross-scope operation visibility, fresh-process empty ACP failure, same-ID retry,
zero probe prompts, native alternative, repeated seq=0, scoped sequence gaps,
event coalescing, sustained progress, hard deletion/late-response guards,
SDK-wrapped errors, scope cursor stability and actual scope index selection.
The old non-red late-response test now uses a deletion as its hard invalidation
trigger; separate new tests assert the intended non-cancelling soft-update path.

Backend cwd: `packages/opencode`:

```sh
bun test --timeout 30000 test/session/graph.test.ts test/sync/graph-scope.test.ts test/storage/session-fork-migration.test.ts test/server/httpapi-session-graph.test.ts test/server/httpapi-sync.test.ts test/server/workspace-routing.test.ts test/session/fork.test.ts test/session/fork-acp.test.ts test/session/lineage.test.ts test/session/code-mode-state.test.ts test/session/instruction-state.test.ts test/session/messages-pagination.test.ts test/session/input.test.ts test/sync/index.test.ts test/v2/session-message-updater.test.ts test/server/httpapi-workspace.test.ts test/server/httpapi-workspace-routing.test.ts test/agent-backend/acp-client.test.ts test/session/channel.test.ts test/session/external.test.ts
```

Exit 0: **232 pass / 1 existing skip / 0 fail / 1012 assertions**, 30.84 s.
`/tmp/opencode-fork-r2-backend-final-quiet.log`. Migration/query focused tests:
10 pass, including empty/old DB and EXPLAIN index assertions.

App cwd: `packages/app`:

```sh
bun test --preload ./happydom.ts ./src/components/session-graph/model.test.ts ./src/context/session-graph-cache.test.ts ./src/i18n/parity.test.ts
bun run test:unit
```

Focused exit 0: **25 pass / 1392 assertions**;
`/tmp/opencode-fork-r2-app-focused-final.log`.
Full units exit 1: **2305 pass / 1 pre-existing slash-popover advisor-chip fail /
11242 assertions**; `/tmp/opencode-fork-r2-app-all-final.log`. That production
component was not modified and the failure is not counted as passing.

```sh
PLAYWRIGHT_BASE_URL=http://127.0.0.1:4458 PLAYWRIGHT_SERVER_PORT=4208 PLAYWRIGHT_WORKERS=1 bunx playwright test e2e/session/session-graph.spec.ts --reporter=line
FORK_GRAPH_PERF_MANIFEST=/private/tmp/opencode-fork-r2/scale/performance.json PLAYWRIGHT_BASE_URL=http://127.0.0.1:4448 PLAYWRIGHT_SERVER_PORT=4198 PLAYWRIGHT_WORKERS=1 bunx playwright test e2e/session/session-graph-performance.spec.ts --reporter=line
FORK_REPAIR_ROOT=/private/tmp/opencode-fork-r2 FORK_REPAIR_WRITER_LOG=/tmp/opencode-fork-r2-writer-indexed.log FORK_REPAIR_LIVE=1 PLAYWRIGHT_BASE_URL=http://127.0.0.1:4448 PLAYWRIGHT_SERVER_PORT=4198 PLAYWRIGHT_WORKERS=1 bunx playwright test e2e/session/session-graph-repair.spec.ts --repeat-each=2 --reporter=line
```

All exit 0: original **10 pass** (25.4 s), six real API scale cases **6 pass**
(35.2 s), repeated returned-scenario/390x844 native-alternative flow **4 pass**
(57.7 s). Logs respectively `original-e2e-fixture.log`, `scale-ui.log`,
`e2e-indexed.log` under `/tmp/opencode-fork-r2-`.
The original fixture suite uses isolated 4208/4458, fixed models/ACP subprocess
fixture, private cwd/HOME/XDG and no real credentials. The live/pressure suite
uses 4198/4448 and actual data; graph responses are not mocked.

SDK cwd `packages/sdk/js`: `bun run ./script/build.ts` and `bun run typecheck`
exit 0. Backend/app/desktop `bun run typecheck` also exit 0. Prettier checks and
`git diff --check` pass. Only this build's unrelated generated model-snapshot
drift and wrong-cwd Playwright `.last-run.json` were removed; no prior user
changes existed at the start. No credentials/config/auth or built app is staged.

## Actual Runtime Evidence

- Bun and Node sidecars rebuilt successfully with **59 migrations**. Final Bun
  version `1.18.74-kettu-userslelouchappsopencodeopencode-acp-cha.202612080837`;
  build logs `/tmp/opencode-fork-r2-build-{bun,node}-final.log`.
- Actual sidecar native source/fork conversation recalled `juniper-64`. A real
  failed ACP seed target then rejected message, prompt_async, shell, command and
  flush with structured 409/forkID; it retained zero messages.
  `/tmp/opencode-fork-r2-live.log`, private-root `live-repair.json`.
- Real **Codex and Claude** empty-seed creation both produce the new restoration
  error. Explicit retry preserves local target and remote ID; cancellation works.
  `/tmp/opencode-fork-r2-restore.log`, private-root `restore.json`.
  This does **not** claim these adapters support empty ACP seed continuation.
- The writer remained active throughout 1000-node pagination, zoom and search;
  its counters increased 851 -> 976 and 1126 -> 1201 in the final repetitions.
  First paint 9010/5966 ms; full load 14834/12824 ms; 17 cards rendered. These are
  machine/load observations, not an SLO. Scoped cursors stayed valid while the
  other project changed. Writer was stopped only after those tests completed.
- Actual API-created wide/deep 100/500/1000 samples passed all six UI cases.
  1000 wide/deep full-load 7729/5779 ms, zoom 29.8/25.7 ms, search 49.5/35.2 ms,
  17/13 rendered cards. API medians: wide 175/226/289 ms; deep 188/241/305 ms.
  Samples `/private/tmp/opencode-fork-r2/scale/performance.json` and
  `/tmp/opencode-fork-r2-scale-api.log`. No 10k-active-node/GPU claim is made.
- Kettu browser_navigate 4448/API4198 returned 200. The real graph was opened and
  inspected: 100 loaded with 900 further outgoing nodes; no blank/loading loop.
  Phone native-alternative screenshot has OpenCode selected, a fresh reference
  preview, unchecked consent and disabled create, not an automatic downgrade.
- Development Electron was first identified by CDP/process parentage. Its
  missing local Electron binary was replaced only by selecting the already
  installed matching npm Electron 41.2.1 executable, not OpenCode.app. Only the
  verified own development process group was terminated/restarted; the installed
  app was not stopped. Final renderer 5198/CDP9222, Node sidecar 4298, isolated
  onboarding profile/in-memory DB, private config path. The generalized
  `packages/desktop/scripts/validate-session-fork.ts` sent/received actual messages,
  forked, received `silver-47`, and inspected 2 nodes / 1 edge. No display lease
  APIs or assumed keyboard shortcuts were used. Logs read directly:
  `/tmp/opencode-fork-r2-desktop-final.log` and `electron-final.log`.

Screenshots: `/tmp/opencode-fork-r2-{continuous,native-alternative,electron}.png`.
Only explicitly selected safe test logs, own-marker answers and screenshots are
included in `/tmp/opencode-fork-r2-evidence.tar.gz`, not private configuration,
auth files, raw backend/adapter logs, databases or session stores.

## Failed Attempts And Remaining Boundaries

Early runs are retained, not silently relabeled: repeated legacy seq=0 and SDK
error-body loss were discovered by live failure and then fixed; an intermediate
pressure repetition had 3 pass/1 first-paint timeout before scope indexes; the
final indexed repetitions passed all four with the original 10-second first-paint
assertion. Heavy simultaneous runs had workspace/channel timeouts; isolated
28-test rerun and final normal-load backend matrix passed without test changes.
The original pure-fixture UI suite was initially aimed at the mixed real-adapter,
repository-cwd/fixture-generation service (2 pass/8 fail); this is retained in
`/tmp/opencode-fork-r2-original-e2e.log`, not presented as acceptance. Its final
fixed, credential-free fixture environment passed the unchanged 10 tests.
Initial harness path/disabled probe/wrong-cwd/Electron-start failures were not
counted as validation. The full app's old slash-popover failure remains.

Unchanged prior validation limits remain explicit: Pi authentication, two real
remote workspace servers with long-lived reconciliation, imported external ACP
UI discovery, every vendor's signed/multimodal history and 10k-active-node/frame
profiling were not newly proven. This round does not pretend that prior fixture
coverage substitutes for them. The independent review still belongs to workflow
step 6 after revalidation.

## Reproduction And Services

`packages/opencode/script/validate-fork-repair.ts` supports `fixture`, `refresh`,
`writer`, `live`, `restore`. Use a new isolated root for a new fixture dataset;
after server restart use refresh, not another fixture population. Live/restore
are opt-in real provider/adapter calls; never run them as ordinary unit CI.
`validate-fork-performance.ts` now accepts `FORK_GRAPH_PERF_ROOT` so earlier
evidence need not be overwritten. Source scripts, tests and generated migration
are committed, not just terminal commands.

Own services left available for workflow revalidation: 4198 backend terminal
`a64bdb3f-d4df-4629-9a9e-f0f0d9813b51`, web4448
`31013c19-4aa6-479b-8ee1-b57e4475324f`, development Electron
`2890fffa-10e5-43de-aa88-27c304e3912c`; fixture backend4208
`6f004b50-e49a-49dc-b746-11a4ac36dcce`, web4458
`e3f4ac0e-c6af-4b54-ab3e-5cd783ec0fd8`. Writer is stopped. Actual SQLite 4198:
`/private/tmp/opencode-fork-r2/data/opencode/opencode.db`; runtime log
`/tmp/opencode-fork-r2-backend-indexed.log`. Private credentials are only in
0600 temporary config/auth under the isolated root, never in git or the evidence
archive. Other sessions' 4196/4446 services were not stopped.
