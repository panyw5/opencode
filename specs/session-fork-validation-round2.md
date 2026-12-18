# Session Fork Graph: Validation Round 2

2026-12-08. Workflow step 5, round 2. Implementation baseline `cd8dc5f65d`.
Outcome: validation passed for the defined first-version paths, with the explicit
adapter and regression limits below. Independent review remains workflow step 6.
No branch switch, push, publication or installed OpenCode termination occurred.

## Repair Revalidation And One Additional Fix

- The original two HTTP admission regressions and foreign-project cache regression
  are retained and now pass. Preparing/failed/unknown-seed inputs have declared
  409 responses with operation identity before async acknowledgement; execution
  gates remain intact. The 24-file backend run passed 253 tests / 1 existing skip /
  0 failures / 1102 assertions in 34.14 s (`/tmp/fork-v2-backend.log`). It includes
  migration, index selection, grouped sync, tombstone/savepoint, proxy-body,
  all input routes, uncertain first delivery, exact anchors, 150-turn history,
  opaque signature fields, attachments and subagent deletion.
- Real Codex and Claude empty ACP seeds both return the specific
  `ACP_EMPTY_SESSION_UNRESTORABLE`, not generic success or a silent fallback.
  Explicit retry retains the same local/remote identity; cancellation succeeds.
  Actual message, prompt_async, shell, command and flush calls to a failed target
  return 409/forkID and leave zero messages. Logs: `/tmp/fork-v2-admission-live.log`
  and `/tmp/fork-v2-restore.log`; private-root `live-repair.json`, `restore.json`.
- This round found the graph header disabled for an old session missing from the
  sidebar metadata cache, despite an authorized session GET returning 200.
  `packages/app/src/components/session/session-header.tsx` now permits the route
  entry independently of that cache. Its existing `DialogCurrentSessionGraph`
  still loads authorized owner metadata and uses explicit workspace graph scope.
  There is no authorization bypass or backend scope inference change.
- Added a regression in `session-graph.spec.ts`: hide sidebar rows and hold source
  metadata reads; the button/dialog must work, then the actual graph renders when
  reads are released. Scale/pressure tests now use the existing graph-entry
  readiness helper rather than the unrelated model editor probe. Business
  assertions, node counts and the 10-second first-paint deadline are unchanged.
  Added focused diagnostic messages for graph entry and reconciliation.
- Live/import/consult validation tools accept an isolated `FORK_TEST_ROOT`;
  added repeatable actual ACP import and attachment/anchor/transfer checks.

## Actual Context Independence

Own rebuilt Bun sidecar is at 4194, HOME/XDG/SQLite/config under
`/private/tmp/opencode-fork-v2`, database `data/opencode/opencode.db`. Both Bun and
Node sidecars were rebuilt first with 59 migrations; version suffix `202612081210`.
Build logs: `/tmp/fork-v2-build-{bun,node}.log`. Only this build's generated model
catalog drift was restored; no existing user modification was reverted.

All following results used real messages and verified actual assistant text:

| Source / Operation             | Evidence                                                                                                                                                                                                                                                                         |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Native copy                    | Remembers prefix `amber-73`, not the later source-only `coral-29`; learns own `indigo-81`; source archive/delete does not prevent continuation                                                                                                                                   |
| Codex 2.5.0 native fork        | New ACP identity, same isolation questions; backend restart strictly reloads the same new ID and recalls prefix/branch values                                                                                                                                                    |
| Claude 0.101.0 native fork     | New ACP identity, same independence and post-restart continuation                                                                                                                                                                                                                |
| Native context-seed            | Confirmed seed, first question, source delete and actual post-restart recall pass                                                                                                                                                                                                |
| Real Codex CLI consultation    | Projection remains byte-for-byte unchanged; independent native seed answers `jade-62`; opt-in test 1 pass / 7 assertions in 30.59 s                                                                                                                                              |
| Actual Claude discovery/import | Create own remote session directly, stop it, discover it, preview it, bind through the same API as the import picker and warm strict load; remote history is replayed, graph kind is ACP, native fork has a new remote ID and does not know later source-only `cobalt-32`        |
| Inline text attachment         | Actual model reads `plum-58`; before-first-user branch is empty, after-assistant prefix has remapped IDs and equal attachment URL bytes; source archive/delete, transfer copy/new ID, move/same ID and real subsequent recall pass; moved graph redacts its cross-project source |

Logs `/tmp/fork-v2-{native,codex,claude,native-seed,consult,import,import-final,attachment}.log`
and `/tmp/fork-v2-restart-{codex,claude,native}.log` contain safe test markers.
Private-root `live-*.json`, `import.json`, `attachment.json` retain actual own IDs.
No production conversation was a source, imported, forked, or mutated.

Actual capability probes still show native fork/load for Codex and Claude. Pi
is now 0.0.35 and advertises load/list/delete but no fork. No authenticated Pi
prompt or successful empty ACP seed continuation is claimed. Empty ACP seeds
remain an explicit supported failure; the native-reference alternative requires
a new request, fresh preview and unchecked consent. Fixture tests additionally
cover missing/null/method-missing/collision/disconnect/load-absent and uncertain
first-send behavior, without pretending those fixtures are real adapters.

## Real Workspace Reconciliation

`bun run --conditions=browser script/validate-fork-sync.ts` ran two independent,
credential-free HTTP/SSE backends, not shared-memory mocks. Own authority 4214,
controller 52714, root `/private/tmp/opencode-fork-sync-iMQNtN`, workspace
`wrk_fork_sync_fixture`. The actual workspace loop passed connected changes,
offline delete/archive/create, replica restart, authority restart and subsequent
delta, foreign relay exclusion, online source tombstone and surviving independent
descendant. `/tmp/fork-v2-sync.log` records `SYNC_PASS`, 4 nodes / 3 edges.
Authority/replica logs under that private root were available and inspected.
The real controller UI test passed with explicit workspace on graph/fork/preview/
operation/anchor reads; omitting it returns 409. No paid model was used by this
credential-free synchronization suite.

## UI And Performance Results

Final browser suites use optimized frozen development-flag builds to avoid HMR
interference, not production-bundle/API-port assumptions. Build command from
`packages/app`, repeated with ports 4194, 4215 and 52714 and distinct outDirs:

```sh
VITE_OPENCODE_SERVER_HOST=127.0.0.1 VITE_OPENCODE_SERVER_PORT=4194 bun -e 'import {build} from "vite"; await build({build:{outDir:"/private/tmp/opencode-fork-v2/web-live"},define:{"import.meta.env.DEV":"true"}})'
```

Local builds passed in approximately 19-20 seconds; existing large-chunk warnings
remain. Preview ports were 4474 (live), 4475 (credential-free fixtures), and 4476
(real controller). Tests use independent output folders under `/tmp`, with one
worker each, not concurrent writes to a shared Playwright result directory.

- Final original + workspace fixture suite, including the new uncached-entry
  regression: **12 pass**, 22.9 s (`/tmp/fork-v2-e2e-fixture-final.log`).
- Final actual controller/workspace suite: **1 pass**, 6.0 s
  (`/tmp/fork-v2-e2e-workspace-final.log`).
- Final real metadata scale suite: **6 pass**, 21.3 s
  (`/tmp/fork-v2-e2e-scale-fixed.log`). Every node/edge was API-created.
- Final repeated continuous-writer/real ACP-alternative suite: **4 pass**, 42.4 s
  (`/tmp/fork-v2-e2e-pressure-final.log`). Writer counters increased 2876 -> 2951
  and 3201 -> 3276 while both thousand-node graphs paginated. First paint was
  3923/3927 ms; full load 8988/6231 ms; 17 cards rendered. The writer was stopped
  only after the final repetitions passed.

| Shape / Nodes | API Median / Max ms | Browser Full ms | Zoom / Search ms | Rendered Cards |
| ------------- | ------------------- | --------------- | ---------------- | -------------- |
| Wide 100      | 26.5 / 37.4         | 3347.5          | 27.1 / 28.7      | 17             |
| Wide 500      | 52.5 / 56.8         | 2539.1          | 19.9 / 37.0      | 17             |
| Wide 1000     | 94.9 / 97.1         | 3204.7          | 22.9 / 47.6      | 17             |
| Deep 100      | 23.5 / 28.7         | 2038.5          | 23.0 / 26.3      | 13             |
| Deep 500      | 60.9 / 64.6         | 2550.0          | 25.1 / 29.8      | 13             |
| Deep 1000     | 110.6 / 148.8       | 3247.0          | 22.1 / 36.8      | 13             |

Raw API samples: private-root `scale/performance.json`; seven queries per sample,
including JSON decoding. Browser times include test-driver, metadata admission
and 100-node pagination overhead. These are machine observations, not a release
SLO, GPU profile, or 10k-active-node guarantee.

Initial runs are not relabeled as passing: scale had 1 pass / 5 fail before the
entry fix/readiness correction; pressure had 2 pass / 2 fail before it, and a
concurrent-build intermediate run had 3 pass / 1 ten-second first-paint timeout.
Those logs remain `/tmp/fork-v2-e2e-{scale,pressure,pressure-fixed}.log`. Final
repetitions passed without relaxing timing/count assertions. Cold-start tail
latency under overlapping heavyweight builds remains a performance risk.

Kettu `browser_navigate` opened actual 4474 with 4194 forwarded, HTTP 200.
The previously uncached 500-node root now opens through authorized metadata,
shows 100 loaded / 400 unexpanded and real fork edges; desktop and 390x844
graph/details layout were inspected. The source view's unrelated metadata-cache
population problem is not claimed fixed globally: the graph no longer depends
on it.

Development Electron was identified before restart (dev PID 20731/supervisor
20108), then only those verified development processes were stopped. Installed
OpenCode PIDs were not targeted. Rebuilt Electron uses onboarding-isolated
profile/in-memory DB, private explicit config, renderer 5198/CDP9222, sidecar4294.
Effective keybinds were read; no default shortcut or display-lease API was used.
After the UI edit, the actual native-sidecar script again sent messages, forked,
received `silver-47`, inspected 2 nodes / 1 fork edge, and saved
`/tmp/fork-v2-electron-final.png`; log `/tmp/fork-v2-electron-final.log`.

## Commands, Limits And Handoff

All backend commands below run from `packages/opencode`; browser commands from
`packages/app`. The full 24-file backend command is recorded in the terminal log
and repair/API handoffs; the following are the reproducible opt-in live checks:

```sh
FORK_TEST_ROOT=/private/tmp/opencode-fork-v2 FORK_TEST_URL=http://127.0.0.1:4194 bun script/validate-fork-live.ts codex
FORK_TEST_ROOT=/private/tmp/opencode-fork-v2 FORK_TEST_URL=http://127.0.0.1:4194 bun script/validate-fork-live.ts claude
# After restarting only the own isolated backend:
FORK_TEST_ROOT=/private/tmp/opencode-fork-v2 FORK_TEST_URL=http://127.0.0.1:4194 bun script/validate-fork-live.ts codex --resume
FORK_TEST_ROOT=/private/tmp/opencode-fork-v2 FORK_TEST_URL=http://127.0.0.1:4194 bun script/validate-fork-live.ts claude --resume
FORK_TEST_ROOT=/private/tmp/opencode-fork-v2 FORK_TEST_URL=http://127.0.0.1:4194 bun script/validate-fork-live.ts native context-seed --resume
FORK_TEST_ROOT=/private/tmp/opencode-fork-v2 FORK_TEST_URL=http://127.0.0.1:4194 bun run --conditions=browser script/validate-fork-import.ts
FORK_TEST_ROOT=/private/tmp/opencode-fork-v2 FORK_TEST_URL=http://127.0.0.1:4194 bun script/validate-fork-attachment.ts
FORK_TEST_ROOT=/private/tmp/opencode-fork-v2 FORK_LIVE_CONSULT=1 bun test test/session/fork-live-consult.test.ts
```

Backend/app/desktop final typechecks pass; SDK typecheck passed in the initial
matrix. Focused scope/model/cache/i18n: 28 pass / 1410 assertions. Full app units
remain 2308 pass / 1 existing untouched slash-popover advisor-chip failure /
11260 assertions (`/tmp/fork-v2-app-all.log`), not an all-green repository claim.
Prettier and diff checks pass. No backend production source/schema/SDK changed
in this validation step. No real vendor-signed multimodal corpus, authenticated
Pi continuation, cross-host long-duration faults or 10k-active-node/frame profile
was newly verified. Actual text attachment consumption and same-host dual-process
workspace restart coverage are stronger than the first-round fixture-only limits.

Read own backend logs directly: `/tmp/fork-v2-backend-live.log`,
`/tmp/fork-v2-backend-restarted.log`, `/tmp/fork-v2-electron.log`. Unsupported
`_auth/status_update` and auxiliary external-model share-subscriber warnings are
retained; they did not prevent the verified own replies. Credentials/config,
raw adapter logs, databases and session stores are excluded from the selected
safe evidence archive `/tmp/fork-v2-evidence.tar.gz`.

On the user's terminal-clutter correction, 29 own finished/unneeded terminal
tabs were closed. Remaining own tabs were reused for final restart/verification,
not multiplied further; user terminals and installed OpenCode were untouched.
Transient fixture/controller services were stopped after their tests. Native
backend4194, preview4474 and development Electron are available for review; the
dual-process fixture can be recreated with `validate-fork-sync.ts` rather than
leaving its extra service tabs open. Workflow step 6 should independently review
the input gates, scoped reconciliation, proxy body handling and graph entry fix.
