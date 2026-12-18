# Session Graph UI: Round 4

2026-12-09. Workflow step 4, baseline `cc269ded07`, initially clean worktree.
Read root/app/e2e/desktop AGENTS, review `art_01M9B9WPTZ63TTF89909AFM4TW`, and
`session-fork-review-round4-handoff.md` / `session-fork-graph-api-round4.md`.
Preserve `cfd577c8a8` list-revocation and ownership-handoff repairs and
`cc269ded07` verified-prefix/peer-scope/SSE fixes; these are prior work, not new
UI production changes in this round.

## Actual Changes

No additional production defect was found in this UI revalidation. No product
logic, API/SDK, schema, dependency, migration or default behavior changed.

- `packages/app/src/context/global-sync/session-list-snapshot.test.ts`: two new
  tests cover per-ID renewed authorization, another revocation while that list
  is pending, failed/denied renewal, late metadata fencing, obsolete request
  cleanup and directory isolation. A valid new list can regrant A without
  accidentally regranting B; another list containing B is required to restore B.
- `packages/app/e2e/session/session-fork-revocation.spec.ts`: additionally wait
  for the blocked-metadata-triggered fresh list commit and verify it still
  excludes the revoked source. This checks actual coalesced recheck execution,
  not only the initial held-list filtering. Added safe phase/session-ID logs to
  distinguish navigation, held list, withdrawal, old commit and fresh recheck.
  Existing private-title, independent-branch, graph and late-metadata assertions
  remain unchanged; no timeout increase, sleep, skip or relaxed assertion.
- `specs/session-fork-graph-ui-handoff.md`: latest-round link; this file records
  verification and remaining limits.

The previous metadata-request generation, tombstone filtering, root counts,
no-store list reads and coalesced regrant checks remain the actual production
fix. Fresh authorization is established by a newly started authorized list,
not by arbitrary late metadata. Forks remain independent of parentID and disk
isolation. No inferred old lineage, reconnection, merge or fallback was added.

## Commands And Results

App cwd `packages/app`:

```sh
bun test --preload ./happydom.ts src/context/global-sync/session-list-snapshot.test.ts src/context/global-sync/event-reducer.test.ts src/context/session-graph-cache.test.ts src/components/session-graph/fork-draft.test.ts src/components/session-graph/model.test.ts src/components/session-graph/scope.test.ts src/i18n/parity.test.ts
bun test --conditions=browser --preload ./happydom.ts ./test-browser/fork-journal.test.ts
bun run typecheck
bun test --preload ./happydom.ts ./src
bun x tsc --noEmit -p e2e/tsconfig.json
FORK_REVIEW_CONTROL=http://127.0.0.1:4599 PLAYWRIGHT_BASE_URL=http://127.0.0.1:4479 PLAYWRIGHT_SERVER_PORT=4199 PLAYWRIGHT_WORKERS=1 bun run test:e2e -- session/session-graph.spec.ts session/session-graph-review.spec.ts session/session-graph-workspace.spec.ts session/session-fork-revocation.spec.ts --output=/tmp/fork-ui-r4-final-results
FORK_REVIEW_CONTROL=http://127.0.0.1:4599 PLAYWRIGHT_BASE_URL=http://127.0.0.1:4479 PLAYWRIGHT_SERVER_PORT=4199 PLAYWRIGHT_WORKERS=1 bun run test:e2e -- session/session-fork-revocation.spec.ts --repeat-each=3 --output=/tmp/fork-ui-r4-revoke-results
```

- Focused seven files: **62 pass / 0 fail / 1578 assertions**, exit 0;
  `/tmp/fork-ui-r4-focused.log`.
- Persisted journal: **1 pass / 7 assertions**, exit 0,
  `/tmp/fork-ui-r4-journal.log`; app typecheck exit 0, `types.log` (same prefix).
- Final full graph/review/workspace/revocation UI suite: **18 pass in 34.2 s**,
  exit 0, `/tmp/fork-ui-r4-e2e-final.log`. Ordinary source Vite with the actual
  local control endpoint, not a frozen production build.
- Tightened revocation case: **3 pass in 7.0 s**, exit 0,
  `/tmp/fork-ui-r4-revoke-repeat.log`. Each repetition logs all five phases.
  One worker deliberately shares the opt-in controller/profile deterministically.
- Full app: **2315 pass / 1 existing fail / 11328 assertions**, 19.18 s, exit 1,
  `/tmp/fork-ui-r4-all.log`. The unchanged slash-popover test at line 94 still
  expects openai and receives chatgpt. No all-green full repository claim.
- Whole E2E tsc retains old include/composite and other-test errors, exit 2,
  `/tmp/fork-ui-r4-e2e-types.log`; no diagnostic mentions the changed revocation
  test. Production app typecheck passed. Prettier/diff checks pass.

First combined run was **17 pass / 1 timeout**, `/tmp/fork-ui-r4-e2e.log`.
The first revocation case exceeded its existing 60-second test timeout during
the initial source-Vite/desktop/full-unit startup. The exact cause was not
isolated; do not count it as success or claim the subsequent phase logs prove a
cold-loader defect. Added diagnostics, then all three isolated repetitions and
the complete final suite passed without changing timings or business assertions.
Cold-start tail latency remains a validation risk.

## Real Page And Development Electron

Used two Kettu terminals, reusing the test terminal. Before launching, CDP9222
had no listener. Existing validation harness started own child groups:

```sh
# Repository root
FORK_REVIEW_ROOT=/private/tmp/opencode-fork-ui-r4 FORK_REVIEW_CONTROL=1 bun run --cwd packages/opencode script/validate-fork-review.ts stack
FORK_TEST_RENDERER=http://localhost:5199/ FORK_TEST_DIRECTORY=/private/tmp/opencode-fork-ui-r4/electron-project FORK_TEST_CONFIG=/private/tmp/opencode-fork-ui-r4/config/opencode/opencode.json FORK_TEST_SCREENSHOT=/tmp/fork-ui-r4-electron.png bun packages/desktop/scripts/validate-session-fork.ts
```

Own stack API/fixture-model/web/desktop supervisor PIDs: 28636/28637/28645/28646.
API4199, Vite4479, fixture4299, opt-in controller4599. Controller is private test
instrumentation, never a production revocation endpoint. Source UI data/config
are under `/private/tmp/opencode-fork-ui-r4`; no production conversation used.

Dev target `D1D4A4A05E39EE5175296EF5ED9C02E5` at renderer5199/CDP9222. Read effective
keybinds (empty overrides in this private profile). Cold onboarding profile:
`opencode-onboarding-6fb765ff-5a47-45a2-855e-51c4ec067bf8`, Node sidecar4298.
Its backend log `data/opencode/log/2026-12-08T194007.log` records 61 bundled
migrations, memory SQLite and session version `1.18.74-dev.202612081934`.
This uses the preceding API step's already rebuilt/staged bundles; no rebuild
was necessary for test-only changes, and no new build is claimed here.

The script sent/received synthetic local replies, forked and continued with
silver-47, then inspected **2 nodes / 1 edge**. Native IDs:
`ses_ffe5da8d3dd26ffegiXGkz52Gp` / `ses_ffe5da8d3dc2dffez2gyzpKUKk`.
`/tmp/fork-ui-r4-electron.log` exit 0; screenshot was viewed, not merely saved.
This proves native transport/graph wiring, not actual model reasoning or ACP.

Kettu browser_navigate4479 with API4199 forwarded returned HTTP200. Actual own
completed fixture reply plus explicitly consented native context-seed produced
source `ses_ffe5da8d2868bffeO3uWMnXY0y` and target
`ses_ffe5da8d285f4ffej0mgeVdxSG`; safe IDs in `/tmp/fork-ui-r4-browser.json`.
Inspected desktop and 390x844 graph/details, fit, two nodes/one solid edge and
independent seed-pending label. Phone screenshot shows both nodes and separated
help/legend rows; actual inspection reports no horizontal document overflow.
No display lease API, installed-app shutdown, or paid vendor call was used.

Read own API/LLM/desktop/backend logs directly. Retained existing share-next
glm-4.7-free model-directory errors, unpublished dev-plugin background warning
and schema-repair/watcher warnings. One source message read raced fixture grant
withdrawal and logged NotFoundError; revoked content stayed absent and the
independent branch remained available. These are not zero-warning/error logs;
the final stated tests still passed. Backend log timestamp is UTC, UI is local.

## Handoff Boundaries

This round adds only frontend regression coverage/documentation. The latest
backend replay/handoff/SSE matrix and actual dual-server outcomes remain the
previous API step's evidence, not newly rerun here. No new real Codex/Claude/Pi,
import/consultation, cross-host endurance, 100/500/1000 full performance or 10k/GPU
acceptance was performed. Preserve checkpoint peer-upgrade, missing-journal,
private execution migration and materialization/hash-cost limits. Actual V2
main-timeline support is not expanded by these tests. Step 5 and independent
review remain under Kettu's control, not manually started here.

Own validation stack/test terminals and process groups are stopped after checks;
the installed application is not selected or stopped. No installer/store artifact,
branch switch, push or publication. Test sources and this project handoff are the
only changes committed for this round.
