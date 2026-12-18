# Fork review repair: round 3

2026-12-08. Repairs the ten findings in independent review
`art_01M9AXW3G62QFRFAS62GG0TY56` v3, against baseline `3cc1449852`.
This is implementation handoff, not a new independent review or workflow advance.
No branch switch, push, publication, installed-app exit, or display-lease API.
Implementation commit: `2a4db59632`; a formatting-only follow-up normalizes the
generated snapshot JSON and records the final bundled-backend proof below.

## Finding Map

1. **Offline scope revocation.** New `src/sync/checkpoint.ts` and
   `SyncReplicaTable` persist the authority's aggregate set, projection hashes
   and ID-only boundary edges. A configured authenticated workspace pull
   atomically reconciles this set before consuming reconnect deltas. Removed
   remote-owned session/content/event projections are pruned directly, without
   `Session.remove` recursion or deleting independent branches. FTS and streaming
   caches are cleared. ID-only `session.revoked` clears frontend history,
   prefetch, permissions/questions and session lifecycle metadata. Explicit
   upstream 401/403 also withdraws the replicated grant. Raw late session/message/
   permission metadata is fenced by the current manifest. Raw fork metadata is
   replaced by sanitized checkpoint notifications. Workspace deltas no longer
   use the permissive legacy `workspaceImport` exception.

2. **Late A overwrites B's request journal.** `SessionGraphProvider` owns one
   persisted journal for all forms. `context/fork-journal.ts` mutates individual
   keys with request-ID compare-and-set, including inspect/cancel/late success.
   No form writes a captured entries snapshot. A browser regression closes A
   while its real successful response is held, starts B, loses B's response,
   releases A, reloads, and retries B with the same request ID. It verifies two
   distinct targets total, not a duplicate B branch. The browser-platform
   modifier and dialog teardown gate are observed rather than assuming a keybind
   or sleeping for an animation.

3. **Migrated scope cannot reconstruct old Prepared history.** The versioned
   `/sync/checkpoint` pull exports current authorized projections rather than
   rewriting historical events. Immutable raw origin logs remain on the
   authority. Fork worker ownership is omitted and public request scope is an
   opaque `scope_sha256:` value, also on operation/cancel REST responses.
   Current endpoint IDs, requested/resolved anchors and independent identities
   remain intact. Only complete, contiguous, currently authorized session
   journals accompany a checkpoint; old workspace/location envelopes are not
   smuggled through replay. New and partially populated databases can install a
   checkpoint at its watermark, then resume strict deltas.

4. **Overview loses restricted boundaries.** `session/graph.ts` includes adjacent
   foreign endpoint IDs as redacted candidates even without focus. Prefix paging
   delivers an edge when its second endpoint arrives. Replicas use ID-only
   persisted boundaries after the raw fork aggregate is revoked. No foreign
   title, path or anchor is introduced.

5. **Remote pending seed can detach before losing its private snapshot.**
   `Workspace.sessionWarp` rejects remote-origin lineage transfers to null/local
   as well as the existing remote-destination restriction, before claim, patch
   application or ownership updates. This includes incident redacted boundaries
   when a raw fork record is no longer authorized. Private seed/history/context
   execution material is not synchronized or synthesized. The same target and
   owner remain available at the authority.

6. **Soft refresh collapses expanded pages.** The cache remembers the loaded
   window, rebuilds that many pages under a single fresh snapshot, and publishes
   the coherent window together. It never merges different snapshots. A failed
   rebuild retains the last safe page with a visible error; scope/deletion hard
   invalidations still redact it. Selection remains ID-based. Status, rename,
   archive and fork revision regressions verify `a,b` remains `a,b`.

7. **Graph before-user fork loses draft attachments.** Both entry paths now use
   the common form's authorized source-message read and draft extraction.
   A provider-owned pending draft is keyed by server/domain, actual target
   directory and ID, persisted before navigation and consumed by `PromptProvider`
   after readiness. Legacy text/images and V2 user file/agent parts use the same
   extraction path. No prompt is submitted automatically. The UI test creates
   branches through both message and graph-anchor entries and checks the original
   question/image draft and empty target histories.

8. **Selected operation stays preparing.** The details effect tracks the graph
   snapshot as well as selection/query/fork ID. Existing generation checks reject
   late old reads. The UI test holds the preparing read, passively advances the
   same selection, accepts ready, then releases the old response without rollback.

9. **Remote identity and first delivery are conflated.** Details independently
   render `seed.delivery` pending/admitted/unknown with localized explanations.
   Unknown first delivery explicitly says not to resend; it is not reported as
   unknown remote creation. A passive revision UI test checks all three states.

10. **Management/recent entry still requires sidebar metadata.** Both entry gates
    now depend on the route/context, not sidebar session presence. They use the
    existing authorized GET wrapper. Separate UI tests withhold metadata/list
    responses, open each entry, then release the authorized lookup.

The mobile check additionally found compressed overlapping help paragraphs.
`session-graph.css` prevents help-row shrinking and lets the phone canvas shrink
within its available space. A bounding-box regression checks the two help rows
do not overlap. No new graph theme or layout framework was introduced.

## Storage And Protocol

- Generated migration:
  `packages/opencode/migration/20261208140123_sync-replica-checkpoint/`
  (`migration.sql`, `snapshot.json`). Generated with
  `bun run db generate --name sync-replica-checkpoint` in `packages/opencode`.
- Backend: `src/sync/{checkpoint,scope,event.sql}.ts`,
  `src/control-plane/workspace.ts`, `src/session/{lineage,graph}.ts`,
  `src/server/routes/instance/httpapi/{groups/sync,handlers/sync,handlers/session}.ts`.
- Frontend: common fork form/draft conversion, provider-owned journal/drafts,
  prompt consumption, graph cache/details, global-sync revocation cleanup,
  layout entries and EN/ZH/ZHT strings under `packages/app/src`.
- SDK regenerated with `bun run ./script/build.ts` in `packages/sdk/js`;
  generated V2 types/client include checkpoint, declared
  `SYNC_CHECKPOINT_REQUIRED` 409 and the ID-only revocation event.
- Legacy fork request/response payloads and durable event IDs/origin facts are
  retained. No parentID repurposing, title inference, merge/reconnect operation,
  shared-file isolation, remote ID reuse, probe prompt or silent fallback.
- **Peer upgrade required:** workspace peers must implement checkpoint v1.
  Unsupported peers fail explicitly, not by falling back to unsafe raw history.
  `/sync/history` returns declared 409 for an obsolete grant, an unsafe historical
  scope, or a journal requiring a checkpoint. There is no checkpoint upload API;
  untrusted `/sync/replay` remains schema/scope checked.
- Reconciliation runs at connect, unknown/fork delta/gap and heartbeat, with a
  10-second pull deadline. Network failures are not evidence of deletion; the
  last offline projection can remain until a verified authoritative manifest or
  explicit authenticated denial arrives. Previously downloaded independent
  branch content is not retroactively erased as if it were the revoked source.

## Verification

Final frozen-code results:

- Backend: **275 pass / 1 existing skip / 0 fail / 1286 assertions**, 58.72 s,
  `/tmp/fork-r3-backend-complete.log` (23 files, including the twelve SQLite child
  phases). Final scope/fence subset: 43 pass / 324 assertions,
  `/tmp/fork-r3-fences-final.log`. Authenticated SSE reconnect denial also passed
  alone: 1 pass / 79 assertions, `/tmp/fork-r3-auth-revocation.log`.
- App focused cache/graph/revocation tests: **43 pass / 425 assertions**,
  `/tmp/fork-r3-app-focused.log`. Browser-condition persisted journal test:
  **1 pass / 7 assertions**, command below. Full app:
  **2310 pass / 1 existing fail / 11286 assertions**, 19.59 s,
  `/tmp/fork-r3-app-all-final.log`. The existing
  `prompt-input/slash-popover.test.ts:94` expectation is `openai` versus `chatgpt`;
  it was not changed and the full suite is not claimed green.
- Actual browser integration: **16 pass**, 35.0 s,
  `/tmp/fork-r3-e2e-complete.log`. Includes the real delayed-A/unknown-B/reload
  request journal race and phone help geometry. The isolated journal UI case
  separately passed in 5.7 s (`/tmp/fork-r3-e2e-journal-final2.log`).
- Real two-server HTTP synchronization/restart: **SYNC_PASS**,
  `/tmp/fork-r3-sync-complete.log`; authoritative and replica logs/result are in
  `/private/tmp/opencode-fork-sync-oSDS0E`. Streamed forks/input/rename, offline
  delete/archive/create, authority restart and new delta, foreign relay isolation,
  and online source tombstones all passed. These are credential-free sessions,
  not a new cross-host or paid-ACP test.
- Final native graph metadata baseline: 100/500/1000 nodes in
  **34.5/38.7/43.8 ms** (single samples in backend complete log). No new GPU,
  10k+, or complete scale-UI performance claim is made.
- Backend/app/SDK/desktop typecheck all exit 0. Logs:
  `/tmp/fork-r3-{backend,app,sdk,desktop}-types.log`. SDK regeneration exit 0:
  `/tmp/fork-r3-sdk-generate.log`. E2E project tsc still exits 2 on existing
  include/other-test errors; no new review test diagnostic:
  `/tmp/fork-r3-e2e-types-final.log`.
- Final predev rebuilt/staged Bun and Node sidecars successfully with 60
  migrations: `/tmp/fork-r3-predev-complete.log`. Current cold development
  Electron was PID 28832, Node sidecar 28901, isolated onboarding profile
  `opencode-onboarding-6335a20a-8a0b-4c27-8a93-40bb5a7ae629`.
  CDP sent and received synthetic fixture messages, forked and continued, then
  displayed **2 nodes / 1 fork edge**:
  `/tmp/fork-r3-electron-complete-test.log` and
  `/tmp/fork-r3-electron-complete.png`. Backend, main and HTTP replica logs were
  read directly, including the current cold profile's backend log
  `data/opencode/log/2026-12-08T144551.log`.
  That log explicitly records `count=60 mode=bundled`, `path=:memory:`, and the
  created session's backend version `1.18.74-dev.202612081442`, confirming this
  cold process used the rebuilt bundle rather than an installed backend.
- Kettu `browser_navigate` returned HTTP 200 at 4479/API4199; actual two-node
  context-seed graph details showed pending first delivery at desktop and
  390x844. The phone graph was fitted and the corrected help rows visually
  checked. Final Prettier/diff checks pass.

Initial harness failures were resolved rather than counted as passes: incomplete
test service layers; obsolete history-only proxy fixtures; one removed empty
generated migration directory; an invalid tiny PNG fixture; missing preview
request ID; assuming optional legacy fork response metadata; and test key dispatch
before the dialog provider's close gate. Their exploratory logs remain under
`/tmp/fork-r3-*`. None changed an original red assertion to accept its bug.

Cleanup is complete: all eight terminals opened during this round were closed
after the user asked to avoid terminal accumulation. Final `terminal_list` is
empty; 4199/4479/4299/4298/5199/9222 have no listeners. Only verified development
Electron PIDs with this round's isolated profiles were stopped. No installed
OpenCode process was selected or stopped. Restart instructions below are for
subsequent workflow validation, not currently running services.

Runtime caveat: the successful two-server run's authority log ends with Bun
1.3.9's `Internal error: directory mismatch ... tsconfig.json` warning during
shutdown, after the checks and `SYNC_PASS`. It is retained in the log, not
silently counted as a clean runtime shutdown or a new feature regression fix.

Backend cwd `packages/opencode`:

```sh
bun test --timeout 30000 test/session/graph.test.ts test/sync/graph-scope.test.ts test/storage/session-fork-migration.test.ts test/server/httpapi-session-graph.test.ts test/server/httpapi-sync.test.ts test/server/workspace-routing.test.ts test/session/fork.test.ts test/session/fork-acp.test.ts test/session/lineage.test.ts test/session/code-mode-state.test.ts test/session/instruction-state.test.ts test/session/messages-pagination.test.ts test/session/input.test.ts test/sync/index.test.ts test/v2/session-message-updater.test.ts test/server/httpapi-workspace.test.ts test/server/httpapi-workspace-routing.test.ts test/agent-backend/acp-client.test.ts test/session/channel.test.ts test/session/external.test.ts test/sync/lineage-reconciliation.test.ts test/sync/checkpoint-process.test.ts test/control-plane/workspace.test.ts
bun run typecheck
bun run ./script/validate-fork-sync.ts
```

`checkpoint-process.test.ts` runs twelve child-process phases against separate
authority/old/new/partial SQLite files: offline scope exit; partial boundary seed;
detach rejection before claim; both endpoints entering W2 without exporting W1;
zero-body acknowledged reconnect; source deletion; no recursive branch loss;
late content/permission metadata rejection. The parent logs each child phase and
its assertion count. Proxy-only fixture servers were upgraded to actual scoped
checkpoint packets, not made to accept incorrect production behavior.

App cwd `packages/app`:

```sh
bun test src/context/global-sync/event-reducer.test.ts src/context/session-graph-cache.test.ts src/components/session-graph/scope.test.ts src/components/session-graph/model.test.ts
bun test --conditions=browser --preload ./happydom.ts ./test-browser/fork-journal.test.ts
bun test --preload ./happydom.ts ./src
bun run typecheck
PLAYWRIGHT_BASE_URL=http://127.0.0.1:4479 PLAYWRIGHT_SERVER_PORT=4199 PLAYWRIGHT_WORKERS=1 bun run test:e2e -- session/session-graph.spec.ts session/session-graph-review.spec.ts
bunx tsc --noEmit -p e2e/tsconfig.json
```

Isolated, credential-free functional harness (reuse terminals, close them after):

```sh
# From repository root, separate long-running commands only while needed.
bun run --cwd packages/opencode ./script/validate-fork-review.ts llm
bun run --cwd packages/opencode --conditions=browser ./script/validate-fork-review.ts server
VITE_OPENCODE_SERVER_HOST=127.0.0.1 VITE_OPENCODE_SERVER_PORT=4199 bun run --cwd packages/app dev -- --host 127.0.0.1 --port 4479 --strictPort
SKIP_REMOTE_WEB=1 bun run --cwd packages/desktop predev
bun run --cwd packages/opencode ./script/validate-fork-review.ts desktop
FORK_TEST_RENDERER=http://localhost:5199/ FORK_TEST_DIRECTORY=/private/tmp/opencode-fork-r3/electron-check FORK_TEST_CONFIG=/private/tmp/opencode-fork-r3/config/opencode/opencode.json FORK_TEST_SCREENSHOT=/tmp/fork-r3-electron-check.png bun packages/desktop/scripts/validate-session-fork.ts
```

The harness writes only its isolated `/private/tmp/opencode-fork-r3` profile and
uses a localhost SSE model fixture returning `silver-47`. Desktop startup uses a
new onboarding profile, CDP 9222, renderer 5199 and Node sidecar 4298. Both Bun and
Node bundles are rebuilt/staged by predev (60 migrations). Functional replies
prove transport/sidecar/fork wiring, **not real-model context reasoning**.
Installed OpenCode is never selected or stopped. Kettu browser checks use
`browser_navigate` at 4479/API4199 and inspect graph/details at desktop and
390x844; the mobile help overlap is checked after correction.

## Remaining Boundaries

- Real Codex/Claude/Pi paid/authenticated conversations were not repeated in this
  repair. Locked ACP fixture tests run; prior real-adapter evidence remains in
  the validation handoffs and is not described as a new result here.
- No new proof for Pi authentication, all real multimodal/signature variants,
  cross-host long-running faults/credential revocation or 10k+/GPU rendering.
- Checkpoint production currently hashes/materializes authorized public history
  to determine changes. Large remote histories need further memory/latency and
  paged-checkpoint work; this round does not claim a large-history sync budget.
  The 10-second deadline fails visibly instead of exporting unauthorized logs.
- Remote lineage ownership/private execution migration remains deliberately
  unsupported. Null/local detach is rejected rather than stranding a seed.
- Full app/E2E typechecking limitations are reported explicitly in final results;
  no original red regression is deleted, skipped, or changed to accept its bug.
