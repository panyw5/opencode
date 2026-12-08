# Round 6: Atomic Workspace Handoff Fence

Baseline `a9180e7f9d`, branch
`kettu/userslelouchappsopencodeopencode-acp-cha`. Repairs the confirmed P1 in
review `art_01M9BV07QWQ3WM0QCVFES1J2KD`. No push, publication, branch switch,
installed-application shutdown, automatic workflow-stage dispatch, or changes
to fork lineage semantics/ACP behavior.

## Contract and Implementation

- `/sync/steal` no longer falls back from owner validation to scope membership.
  Its check runs inside the queued event's immediate write transaction, before
  its projector or sequence increment. It requires the actual owner, current
  project/workspace, stored verified import witness, requested replay head, and
  current journal head to agree. Rejection is declared `SYNC_REPLAY_CONFLICT`
  HTTP409, with no event/projection mutation or success ownership receipt.
  Success is returned only after the event transaction commits.
- Migration `20261208220916_checked-sync-handoff` adds nullable
  `event_sequence.verified_import`, including project, workspace, sequence and
  event ID. Existing histories get NULL, never inferred trust. Verified imports
  must cover the prefix continuously from sequence zero across batches. The
  whole replay batch and its verified watermark share one immediate transaction;
  rejected certification rolls back the whole batch and ownership change.
- Local journal writes, ownership claims (including checked claims), and
  checkpoint reconciliation invalidate the witness. A retained old witness
  cannot override a changed current owner; an older client cannot consume a
  newer import's witness. No scope relaxation or arbitrary owner overwrite.
- Replay ACKs expose `head: {seq,id}`. Steal requires that head operationally
  (missing head receives structured409 rather than a schema-only failure).
  Capabilities add `workspaceHandoff: checked-head-v1`. The workspace caller
  negotiates it before claims/patch I/O, validates every replay ACK against that
  exact batch, and submits its exported final head. Old peers are explicitly
  refused; no unsafe compatibility fallback. Destination409 does not trigger
  the source's claim or exclusion-resume path. The regenerated SDK carries this
  additive contract.

Backend files: `src/sync/{index,event.sql,handoff,checkpoint}.ts`,
`src/server/routes/instance/httpapi/{handlers,groups}/sync.ts`,
`src/control-plane/workspace.ts` under `packages/opencode`, plus migration SQL
and generated snapshot. SDK: `packages/sdk/js/src/v2/gen/{sdk,types}.gen.ts`.

Regression files under `packages/opencode/test`:
`server/httpapi-sync.test.ts`, `control-plane/workspace.test.ts`,
`sync/index.test.ts`, `storage/session-fork-migration.test.ts`.
Actual network harness: `packages/opencode/script/validate-sync-steal-race.ts`;
the existing `validate-fork-sync.ts` server fixture gains only an opt-in
`FORK_SYNC_SELF_REMOTE` target for controlled patch transport. Its default
two-peer acceptance flow is unchanged.

## Verification

Independent red reproducer was run unchanged, cwd `packages/opencode`:

```sh
bun test --tsconfig-override ./tsconfig.json --preload ./test/preload.ts --timeout 30000 /tmp/fork-sync-third-review.test.ts
```

Before: **0 pass / 1 fail / 3 assertions**, actual200 with project-owned sequence,
`/tmp/fork-r6-steal-before.log`. Final: **1 pass / 0 fail / 3 assertions**,
actual structured409, `/tmp/fork-r6-review-repro-final.log`.
The committed owner regression also passes a valid pre-claim head and retained
witness, proving rejection is not merely a missing-head/witness side effect.

Final full backend command, cwd `packages/opencode`:

```sh
bun test --timeout 40000 test/session/graph.test.ts test/sync/graph-scope.test.ts test/storage/session-fork-migration.test.ts test/server/httpapi-session-graph.test.ts test/server/httpapi-sync.test.ts test/server/workspace-routing.test.ts test/session/fork.test.ts test/session/fork-acp.test.ts test/session/lineage.test.ts test/session/code-mode-state.test.ts test/session/instruction-state.test.ts test/session/messages-pagination.test.ts test/session/input.test.ts test/sync/index.test.ts test/v2/session-message-updater.test.ts test/server/httpapi-workspace.test.ts test/server/httpapi-workspace-routing.test.ts test/agent-backend/acp-client.test.ts test/session/channel.test.ts test/session/external.test.ts test/sync/lineage-reconciliation.test.ts test/sync/checkpoint-process.test.ts test/control-plane/workspace.test.ts test/storage/db-hardening.test.ts test/bus/bus-effect.test.ts test/server/httpapi-proxy-body.test.ts
```

**328 pass / 1 existing skip / 0 fail / 3423 assertions, 87.08s**,
`/tmp/fork-r6-backend-atomic-final.log`. Includes all previous migration,
revocation, raw/boundary/pending-seed TOCTOU, independent branch/source deletion,
ACP protocol/unknown first input, attachments/signatures and v2 regressions.
The 12 new cases cover seven final-steal conflicts, old handoff peers,
source409 ownership/exclusion retention, live blocked-patch detach, file-backed
witness reopen, and atomic certification rollback. Previous red tests remain.

Actual two-process/two-SQLite regression, cwd `packages/opencode`:

```sh
bun run --conditions=browser script/validate-sync-steal-race.ts
bun run --conditions=browser script/validate-fork-sync.ts
```

Final race: **STEAL_RACE_PASS**, root
`/private/tmp/opencode-fork-sync-race-QfvPJ9`,
`/tmp/fork-r6-two-peer-race-atomic.log`. A real source API creates the persisted
history, the target verifies its replay, then its real `sessionWarp` performs
final checkpoint pull and `claimChecked`. A local HTTP proxy holds the subsequent
patch diff request. At that published gate the target's actual SQLite owner is
its project while workspace metadata is still the old workspace. Actual late
HTTP steal returns409. Read-only SQLite snapshots of **both** live processes
prove unchanged source owner/history and unchanged target history during
rejection. Releasing the gate completes the real detach with project ownership.
Only patch transport timing/empty diff is controlled; owner mutation and the
HTTP handler are production code. This is same-host network scheduling, not a
claim about two physical machines.

Final positive flow: **SYNC_PASS**, root
`/private/tmp/opencode-fork-sync-bm9XKM`, `/tmp/fork-r6-live-sync-atomic.log`.
Actual authority/replica processes preserve divergent histories on409, accept
legal same-ID **10+7** event batches with three retained local noReply inputs,
reconcile later authoritative updates, and continue after authority/replica
restart. Those noReply inputs are not model inference. Source deletion,
independent descendants and foreign relay remain passing. Both peer logs were
read directly, including expected prefix conflict and admitted/rejected fences;
safe selection: `/tmp/fork-r6-sync-fences-safe.log`.

Types: `bun run typecheck` in `packages/opencode`, `packages/app`,
`packages/sdk/js`, `packages/desktop`, all exit0; backend final log
`/tmp/fork-r6-types-final.log`, others `/tmp/fork-r6-{app,sdk,desktop}-types.log`.
SDK generated with `bun run script/build.ts` from `packages/sdk/js`, exit0,
`/tmp/fork-r6-sdk-build.log`. Prettier and staged diff checks also pass.

App focused command, cwd `packages/app`:

```sh
bun test --preload ./happydom.ts src/context/global-sync/session-list-snapshot.test.ts src/context/global-sync/event-reducer.test.ts src/context/session-graph-cache.test.ts src/components/session-graph/fork-draft.test.ts src/components/session-graph/model.test.ts src/components/session-graph/scope.test.ts src/i18n/parity.test.ts
bun test --conditions=browser --preload ./happydom.ts ./test-browser/fork-journal.test.ts
```

**63 pass / 1590 assertions**, plus **1 pass / 7 assertions** durable journal;
`/tmp/fork-r6-app-focused.log`, `/tmp/fork-r6-journal.log`. No production frontend
files changed. Full app/E2E/performance suites were not rerun here; prior known
slash-popover openai/chatgpt and E2E include/composite failures are not reclassified
as passing, and no whole-repository-green claim is made.

## Sidecar and Browser

One visible terminal was reused. Both Bun and Node sidecars were rebuilt after
the final backend edit with **62 migrations**, using:

```sh
SKIP_REMOTE_WEB=1 bun run --cwd packages/desktop predev
NODE_ENV=development VITE_OPENCODE_SERVER_HOST=127.0.0.1 VITE_OPENCODE_SERVER_PORT=4192 bun run --cwd packages/app build --outDir /private/tmp/opencode-fork-v6/web
ELECTRON_EXEC_PATH=/private/tmp/opencode-fork-v5/electron-runtime/Electron.app/Contents/MacOS/Electron FORK_TEST_ROOT=/private/tmp/opencode-fork-v6 bun packages/opencode/script/validate-fork-live-stack.ts
```

Final build `/tmp/fork-r6-build-atomic.log`; backend health version
`1.18.74-dev.202612082235`. CDP9222 was checked absent before launching our own
dev Electron5192/Node4292. Effective keybind overrides were read as `{}`; no
display-lease APIs or installed-app operations.

```sh
FORK_TEST_RENDERER=http://localhost:5192/ FORK_TEST_DIRECTORY=/private/tmp/opencode-fork-v6/electron-atomic-project FORK_TEST_CONFIG=/private/tmp/opencode-fork-v6/config/opencode/opencode.json FORK_TEST_SCREENSHOT=/tmp/fork-r6-electron-final.png bun packages/desktop/scripts/validate-session-fork.ts
```

Final Node sidecar actually replied `silver-47` from the fork's prior context;
CDP observed2 nodes/1 edge. `/tmp/fork-r6-electron-final.log` and the inspected
`/tmp/fork-r6-electron-final.png` are the final-build evidence, not an older
prebuilt binary. The first earlier-build sidecar run is retained separately.
Kettu browser_navigate opened4472/API4192 HTTP200 and the actual native family;
checked 2 nodes/1 edge, ready/empty anchor details at 1280x900 and390x844.
The API-only graph smoke is explicitly an empty native fork, not provider
inference. Backend and dev Electron logs were read locally by this agent.

## Diagnostics and Boundaries

- The original bad200 is preserved as a red result. Initial new fixtures needed
  the SyncEvent layer and authority-role routing (first503 was proxy routing, not
  the production race). The DB reopen assertion initially used the HTTP suite's
  intentionally in-memory DB; it was replaced by a real file-backed reopen test,
  not a skip. An existing SSE reconnect test timed out once during concurrent
  work; unchanged isolated cases and the final full matrix pass. Earlier logs
  remain under `/tmp/fork-r6-*`.
- The first two-peer harness attempt selected the wrong default DB filename;
  the next exposed the harness proxy forwarding compressed headers after Fetch
  decompression. Both were fixed only in the harness. Final tests use explicit
  private DB paths and strip those decoded-body headers. Their setup failures
  are retained, not counted as production success.
- Initial noReply graph smoke correctly refused an unanswered user anchor with
  `UNSAFE_ANCHOR`; the valid empty snapshot smoke was then used. No fallback or
  forged assistant answer was added. Known Bun directory-mismatch shutdown
  diagnostics and dev-plugin npm warnings remain recorded, not hidden.
- Peers must upgrade for `checked-head-v1`; missing/stale witnesses require
  verified prefix replay, not forced ownership. Cross-server distributed
  all-or-nothing commit is not claimed: a lost ACK/fault may still require
  explicit reconciliation, never blind journal merging or owner overwrite.
  Large history/hash/pagination budgets, physical cross-host long faults,
  Pi auth, all multimodal/signature variants, 10k+/GPU and paid ACP reruns were
  not newly verified. Previous Codex/Claude evidence remains previous evidence.
- Changes do not merge histories, reconnect edges, infer old fork titles,
  isolate disk files, reuse parentID for lineage or relax unknown-prompt retry
  protections. Follow-up verification/review is left to Kettu's workflow.

## Cleanup and Delivery

The only visible terminal is closed; `terminal_list` is empty. Verified no
listeners on4192/4472/5192/4292/9222 and that recorded own PIDs
79868/80496/80497/80978/80991 exited. Both isolated two-peer scripts returned
exit0 after their own cleanup. No installed application or user ACP client was
stopped. Build-generated models snapshot drift was restored, not committed.

Evidence deliverable: `/tmp/opencode-fork-r6-evidence.tar.gz`, an explicit
whitelist of final test/type/format logs, red/diagnostic runs, safe fence-log
extracts, synthetic graph/race result JSON, and the inspected Electron PNG.
No auth/config/database/runtime binaries, raw provider logs or browser trace.
Test credentials stayed in0600 private temporary config/auth files. Archive
entries are enumerated and text scanned against actual test credential values
without printing those values. It is evidence, not an installer or release.
