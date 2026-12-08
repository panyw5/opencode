# Session Fork Graph: Validation Round 3

2026-12-09. Workflow step 5, baseline `e1fe1747d2`. Outcome: validation passed
within the explicit first-version/adapter limits below. Independent review is
still Kettu's next step, not started here. No branch switch, push, publication,
installed OpenCode exit, or browser display-lease API call occurred.

## Scope And Actual Changes

Read applicable AGENTS, independent review `art_01M9AXW3G62QFRFAS62GG0TY56` v3,
the round-3 engine/API/UI handoffs and approved fork contract. Preserve the ten
product repairs and checkpoint fencing in `2a4db59632` / `1f8f890aaf`; they are
not attributed to this validation step. No new production defect was confirmed.

Two validation-only changes:

- `packages/app/e2e/session/session-graph-review.spec.ts`: release the held old
  operation response in finally, await in-flight route handlers with
  `unrouteAll({ behavior: "wait" })`, then delete the temporary branch. Initial
  runs reached the business assertions but failed during teardown when a graph
  route.fetch outlived its page. No state/race assertion was removed or weakened.
  Initial full run: 16 pass / 1 teardown fail; initial repeated review run:
  8 pass / 2 teardown fails. Final repeated and full runs pass below.
- `packages/opencode/script/validate-fork-pressure.ts`: one visible command owns
  a continuous writer and Playwright runner, waits for published writer progress,
  fails if the writer exits prematurely, and stops only its own child processes
  on completion/failure/interrupt. This avoids extra watcher/test terminals.
  Optional environment strings initially needed explicit defaults for tsgo;
  final backend typecheck and actual pressure execution pass.

## Independent Revalidation Of Review Findings

| Finding                                | Current Evidence                                                                                                                                                  |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Offline revocation and scope re-entry  | Twelve separate SQLite child phases pass, including revoke/new/partial scopes, boundary seed, reconnect, deletion and independent branch survival                 |
| Late checkpoint 200 after newer denial | Real Effect HTTP race ends `final_source=Failure contained=false`; independent local session remains                                                              |
| 401/403 headers with unfinished body   | Both immediate withdrawal regressions pass without waiting for error body completion                                                                              |
| Invalid checkpoint peer                | Error visible, valid offline projection retained, no raw-history downgrade, valid peer recovery passes                                                            |
| Overview restricted boundary           | Graph tests include no-focus candidates and paging; actual moved attachment fork remains related through an ID-only restricted endpoint                           |
| Pending remote seed detach             | Cross-process rejection occurs before claim/ownership changes, including a boundary-only replica                                                                  |
| Closed-A/unknown-B journal             | Persisted CAS unit and actual delayed-A/held/lost-B/reload/same-ID UI scenario pass                                                                               |
| Multipage metadata refresh             | Status/rename/archive/fork revisions preserve the loaded window; failed page-two rebuild retains the last safe snapshot with visible error; explicit retry passes |
| Before-user draft                      | Message and graph-anchor entries restore the same text/image without sending; V2 conversion preserves references/ranges/agents/image bytes                        |
| Passive details / seed state           | Preparing/ready/failed revisions and late old response pass; pending/admitted/unknown delivery is rendered separately from remote creation outcome                |
| Uncached management entries            | Header/command/recent tests with metadata withheld pass and still await authorized owner lookup                                                                   |

Backend matrix: **294 pass / 1 existing skip / 0 fail / 1412 assertions**, 61.61 s,
`/tmp/fork-v3-backend.log`. It also covers migration/index selection, proxy bodies,
rollback/savepoints, input gates, 150-turn history, exact anchors, attachments,
first-send uncertainty and subagent deletion. Twelve child-phase records and
the denial race are present in this log, not merely quoted from earlier steps.

## Real Messages, Isolation And Restart

Own Bun backend 4193 uses HOME/XDG/config/SQLite under
`/private/tmp/opencode-fork-v3`, DB `data/opencode/opencode.db`. Bun and Node
sidecars were rebuilt before runtime acceptance, both with **60 migrations**,
version suffix `202612081623`; `/tmp/fork-v3-build-{bun,node}.log`. The generated
unrelated models snapshot drift was restored; no prior user changes existed.

Actual provider/adapter responses, not noReply or injected transcripts, verify:

- Native copy, Codex **2.5.0**, and Claude ACP **0.101.0**: branch recalls prefix
  `amber-73`, does not know later source-only `coral-29`, learns own `indigo-81`,
  and continues after source archive/delete. Native ACP forks have different
  remote identities; retries use the same target. After restarting only the own
  Bun backend, Codex/Claude strictly reload the same remote IDs and actually
  recall prefix/branch markers. Native context-seed also passes post-restart recall.
- Actual Claude remote creation, discovery, history preview, explicit bind/load,
  history replay and native fork pass. The independent target recalls `ochre-16`
  but not source-only `cobalt-32`; source messages remain unchanged by target use.
- Real text/plain attachment consumption returns `plum-58`. Before-first-user
  history is empty; after-assistant history has equal attachment URLs and new
  IDs. Source archive/delete, transfer copy/new ID, move/same ID, restricted
  source boundary and actual subsequent recall pass.
- Actual Codex CLI consultation creates a read-only projection; independent
  native seed replies `jade-62`, with source messages unchanged. Opt-in test:
  **1 pass / 7 assertions**, 14.58 s, `/tmp/fork-v3-consult.log`.
- Real Codex/Claude empty ACP seeds still cannot reload before their first prompt.
  Both return `ACP_EMPTY_SESSION_UNRESTORABLE`, preserve identity on explicit
  retry, and cancel correctly. Failed targets reject message, prompt_async,
  command, shell and flush with 409/forkID and zero admitted messages. No probe
  prompt or silent backend fallback is used. Native alternative requires another
  preview and unchecked consent; the repeated actual UI cases pass.

Safe result records: private-root `live-*.json`, `import.json`, `attachment.json`,
`live-repair.json`, `restore.json`. Logs `/tmp/fork-v3-{native,codex,claude,native-seed,
import,attachment,consult,admission,restore}.log` and
`/tmp/fork-v3-restart-{codex,claude,native}.log`. Runtime/restart logs were read
directly. No production conversation was imported, forked or mutated.

Actual initialize probes: Codex/Claude advertise fork/load; Pi **0.0.35** has
load/list/delete but no fork. No authenticated Pi prompt is claimed. Missing/null,
collision, method-missing, no-load, disconnect and uncertain first-delivery cases
remain explicit subprocess fixtures, not purported real fault injection.

## Real HTTP/SSE Pair And UI

`validate-fork-sync.ts` ran two independent credential-free HTTP servers and
SQLite stores through the actual workspace loop. **SYNC_PASS** in
`/tmp/fork-v3-sync.log`: online input/fork/rename, offline source delete/archive/
new branch, replica restart, authority restart/new delta, foreign metadata relay
exclusion, online tombstone, independent descendant survival; four nodes/three
edges. Root `/private/tmp/opencode-fork-sync-61qP4x`; actual authority/replica
logs were read and record checkpoint reconciliation and revoked counts.
The pair shuts down its own children, not installed or pre-existing services.
Both logs retain Bun's existing `Internal error: directory mismatch ...
tsconfig.json` shutdown diagnostic after SYNC_PASS; shutdown is not claimed clean.
This is same-host HTTP/SSE coverage, not cross-host endurance or real-model sync.

App focused six-file suite: **50 pass / 1532 assertions**;
persisted browser journal: **1 pass / 7 assertions**.
Final original/review/workspace-fixture UI: **17 pass, 35.0 s**;
review races/passive-state/draft/entry suite with two workers and two repetitions:
**10 pass, 19.3 s**. Logs `/tmp/fork-v3-{app-focused,journal,e2e-final,
e2e-repeat-final}.log`. Render/protocol fixtures are not real ACP reasoning.

Kettu browser_navigate 4473/API4193 returned HTTP200. Inspected the actual Claude
branch and deleted-source placeholder, including post-restart replies. Through
the actual form, explicitly previewed/consented to a native reference branch
`ses_ffe5da977ff4afferWqcyw03up`, left its history empty (GET confirmed zero
messages), and checked **3 nodes / 2 edges / seed pending**. At 390x844 the help
rectangles touch at 780.203125 CSS px, do not overlap, and end at 827. Details
show ready and separately "waiting for the first input". Inline screenshot viewed.

Before restart, identified development Electron 70785/supervisor69749 by executable
path; only those development processes were stopped. Installed OpenCode was not
targeted. Current cold test Electron used onboarding-isolated profile/in-memory
DB, renderer5193/CDP9222/Node sidecar4293 and private explicit config. Effective
keybind overrides were read; no shortcut defaults or display lease APIs assumed.
`validate-session-fork.ts` sent/received actual provider messages, forked, recalled
`silver-47`, inspected **2 nodes / 1 edge**; screenshot viewed at
`/tmp/fork-v3-electron.png`, log `/tmp/fork-v3-electron-acceptance.log`.
Final post-edit CDP read again returned the same two-node/one-edge graph.

## Scale And Sustained Updates

Every sample relationship was created by the real fork API, not direct SQL or
graph route mocks. Seven full metadata queries per sample include JSON decoding.
Raw data: private-root `scale/performance.json`, `/tmp/fork-v3-scale-api.log`.
Browser samples include driver/admission/100-node pagination overhead, not pure
layout CPU or a release SLO.

| Shape / Nodes | API Median / Max ms | Browser Full ms | Zoom / Search ms | Cards |
| ------------- | ------------------- | --------------- | ---------------- | ----- |
| Wide 100      | 21.2 / 26.2         | 2049.3          | 21.1 / 30.9      | 18    |
| Wide 500      | 56.3 / 62.9         | 1571.3          | 26.8 / 35.8      | 18    |
| Wide 1000     | 102.9 / 114.9       | 3258.3          | 25.7 / 51.4      | 18    |
| Deep 100      | 30.9 / 34.2         | 1084.9          | 21.1 / 30.5      | 13    |
| Deep 500      | 73.2 / 84.4         | 1854.8          | 19.1 / 29.2      | 13    |
| Deep 1000     | 135.5 / 154.9       | 2565.8          | 27.7 / 31.7      | 13    |

Scale UI **6 pass, 16.3 s**, `/tmp/fork-v3-scale-e2e.log`. Continuous foreign
writer/native alternative **4 pass, 42.2 s**, `/tmp/fork-v3-pressure.log`:
writer 1 -> 76 and 376 -> 451; thousand-node first paint 2955/3917 ms, full window
8015/10208 ms, 18 cards. Pagination, unchanged scoped cursor, zoom/search and fresh
consent assertions passed while the writer was alive. The new coordinator logs
`PRESSURE_CLEANUP own child processes stopped`; process inspection found no
remaining writer/coordinator. No timing/count assertion was relaxed.

## Reproduction Commands And Remaining Limits

Backend matrix (cwd `packages/opencode`):

```sh
bun test --timeout 30000 test/session/graph.test.ts test/sync/graph-scope.test.ts test/storage/session-fork-migration.test.ts test/server/httpapi-session-graph.test.ts test/server/httpapi-sync.test.ts test/server/workspace-routing.test.ts test/session/fork.test.ts test/session/fork-acp.test.ts test/session/lineage.test.ts test/session/code-mode-state.test.ts test/session/instruction-state.test.ts test/session/messages-pagination.test.ts test/session/input.test.ts test/sync/index.test.ts test/v2/session-message-updater.test.ts test/server/httpapi-workspace.test.ts test/server/httpapi-workspace-routing.test.ts test/agent-backend/acp-client.test.ts test/session/channel.test.ts test/session/external.test.ts test/sync/lineage-reconciliation.test.ts test/sync/checkpoint-process.test.ts test/control-plane/workspace.test.ts test/storage/db-hardening.test.ts test/bus/bus-effect.test.ts test/server/httpapi-proxy-body.test.ts
```

Existing live scripts use `FORK_TEST_ROOT=/private/tmp/opencode-fork-v3` and
`FORK_TEST_URL=http://127.0.0.1:4193`; run native/codex/claude, native context-seed,
then the same saved identities with `--resume` after an own backend restart.
Import, attachment, opt-in consultation and repair live/restore commands are
the same as `session-fork-validation-round2.md` with these root/URL substitutions.
They make real, potentially billed calls; never run as ordinary unit CI.

Pressure coordinator (after `validate-fork-repair.ts fixture`, cwd opencode):

```sh
FORK_REPAIR_ROOT=/private/tmp/opencode-fork-v3 FORK_TEST_URL=http://127.0.0.1:4193 PLAYWRIGHT_BASE_URL=http://127.0.0.1:4473 FORK_REPAIR_LIVE=1 FORK_PRESSURE_OUTPUT=/tmp/fork-v3-pressure-e2e bun script/validate-fork-pressure.ts
```

UI commands (cwd app):

```sh
bun test --preload ./happydom.ts src/components/session-graph/fork-draft.test.ts src/components/session-graph/model.test.ts src/components/session-graph/scope.test.ts src/context/session-graph-cache.test.ts src/context/global-sync/event-reducer.test.ts src/i18n/parity.test.ts
bun test --conditions=browser --preload ./happydom.ts ./test-browser/fork-journal.test.ts
PLAYWRIGHT_BASE_URL=http://127.0.0.1:4473 PLAYWRIGHT_SERVER_PORT=4193 PLAYWRIGHT_WORKERS=1 bunx playwright test e2e/session/session-graph.spec.ts e2e/session/session-graph-review.spec.ts e2e/session/session-graph-workspace.spec.ts --output=/tmp/fork-v3-e2e-final --reporter=line
FORK_GRAPH_PERF_MANIFEST=/private/tmp/opencode-fork-v3/scale/performance.json PLAYWRIGHT_BASE_URL=http://127.0.0.1:4473 PLAYWRIGHT_SERVER_PORT=4193 PLAYWRIGHT_WORKERS=1 bunx playwright test e2e/session/session-graph-performance.spec.ts --output=/tmp/fork-v3-scale-e2e --reporter=line
```

Frozen development-flag web build passed in 19.53 s, preserving the dev API port
and probes without HMR interference; ordinary production HMR/GPU budgets are not
inferred. Backend/app/SDK/desktop typechecks pass; backend rechecked with the new
coordinator. Prettier and diff checks pass. Full app remains **2312 pass / 1
unchanged slash-popover advisor-chip fail / 11299 assertions**, 19.33 s. Whole
E2E tsc exits2 on existing include/composite/other-test errors, with no graph-review
diagnostic. Logs `/tmp/fork-v3-{app-all,e2e-types,types-*}.log`.

Remaining limits: checkpoint v1 peer upgrade is required, with no unsafe raw
history fallback. Large remote-history materialization/hash memory/latency,
paged checkpoints, authenticated Pi continuation, every real signed/multimodal
vendor variant, cross-host long-duration revocation/faults and 10k+/GPU remain
unproven. Signature metadata tests are synthetic; actual text attachment
consumption is not every modality. Remote private execution/seed migration remains
explicitly unsupported. No merge, guessed old lineage or disk isolation added.

Backend/runtime/electron and both sync logs were read directly. Existing external
share-subscriber model warnings, headless owner-browser cancellation warnings and
the Bun shutdown warning are retained, not called a clean log. Selected safe
logs/results/screenshots are in `/tmp/fork-v3-evidence.tar.gz`; no config, auth,
raw adapter logs, session stores or databases are included. The three old own
terminals were reused and only one desktop tab added (maximum four); all own test
services/tabs are closed at handoff, not left for the user to clean up. No user
terminal or installed app was stopped. Independent review remains workflow step 6.
