# Session Graph UI: Round 5

2026-12-09. Workflow step 4, baseline `c71b46cbd5`, initially clean worktree.
Read applicable root/app/e2e/desktop AGENTS, workflow/browser/terminal skills and
`session-fork-activation-round5-handoff.md` / `session-fork-graph-api-round5.md`.
Preserve `8a1f977f8d` retained ACP channel activation and `c71b46cbd5` missing
journal wire omission; neither is attributed to this UI step.

## Fix And Actual Files

The common fork form initially rendered the structured 409 code through its
transient error state, but rendered only `operation.error.message` after journal
recovery. Reloading a known failed operation therefore lost the specific
ACP_ACTIVATION_BUSY / ACP_RELEASE_UNCONFIRMED reason even while its retry action
remained available. Two new browser regressions failed at the post-reload code
assertion against the unmodified form: `/tmp/fork-ui-r5-before.log`, 0 pass / 2 fail.

- `packages/app/src/components/session-graph/fork-dialog.tsx`: render persisted
  operation error as `code: message`, using the existing graph error style and
  matching node-details behavior. Add a metadata-only inspection log with source,
  fork ID, status and code, not chat text or credentials. No strategy, retry,
  permission or ownership semantics changed; no new translation key is needed
  for the machine reason code and server message.
- `packages/app/e2e/session/session-fork-activation.spec.ts`: typed operation and
  409 response fixtures for both errors. Verify code survives reload, strategy
  stays frozen, creation-request resend is disabled, no unknown-creation warning
  or native-reference substitute appears, and explicit retry uses the existing
  fork ID/target. One creation request, one operation retry, zero prompt requests.
  Local source/target ACP metadata are real temporary sessions with distinct
  fixture IDs; preview/create/operation responses are fixtures. This is UI
  contract coverage, not a real ACP fork, new remote identity or activation test.
- `packages/app/src/components/session-graph/model.test.ts`: known activation/
  release failures permit explicit recoverable retry, but ready/nonretryable/
  unknown outcomes do not; neither error offers native-seed substitution. Also
  checks structured SDK error identity extraction.
- `packages/app/e2e/session/session-graph-workspace.spec.ts`: replace its old exact
  message-only assertion with exact `FIXTURE_COPY_FAILED: Workspace operation
fixture` in the operation's live section. Scope/retry/cancel/anchor/journal
  business assertions remain intact; this is a stronger display contract.
- Original UI handoff now links here. This file records commands and boundaries.

No backend, SDK/schema, migration, dependencies, parentID semantics, title-based
lineage, merge/reconnection, disk isolation, automatic prompt, remote-ID reuse
or silent native/seed fallback was added. Existing UI/cache/revocation repairs
remain in place.

## Commands And Results

App cwd `packages/app`:

```sh
bun test --preload ./happydom.ts src/context/global-sync/session-list-snapshot.test.ts src/context/global-sync/event-reducer.test.ts src/context/session-graph-cache.test.ts src/components/session-graph/fork-draft.test.ts src/components/session-graph/model.test.ts src/components/session-graph/scope.test.ts src/i18n/parity.test.ts
bun test --conditions=browser --preload ./happydom.ts ./test-browser/fork-journal.test.ts
bun run typecheck
bun test --preload ./happydom.ts ./src
bun x tsc --noEmit -p e2e/tsconfig.json
FORK_REVIEW_CONTROL=http://127.0.0.1:4599 PLAYWRIGHT_BASE_URL=http://127.0.0.1:4479 PLAYWRIGHT_SERVER_PORT=4199 PLAYWRIGHT_WORKERS=1 bun run test:e2e -- session/session-graph.spec.ts session/session-graph-review.spec.ts session/session-graph-workspace.spec.ts session/session-fork-revocation.spec.ts session/session-fork-activation.spec.ts --output=/tmp/fork-ui-r5-verified-results
PLAYWRIGHT_BASE_URL=http://127.0.0.1:4479 PLAYWRIGHT_SERVER_PORT=4199 PLAYWRIGHT_WORKERS=2 bun run test:e2e -- session/session-fork-activation.spec.ts --repeat-each=2 --output=/tmp/fork-ui-r5-repeat-results
```

- New browser regressions after the fix: **2 pass in 6.0 s**, exit 0,
  `/tmp/fork-ui-r5-after.log`. Original red assertions retained.
- Final complete graph/review/workspace/revocation/activation UI suite:
  **20 pass in 39.8 s**, exit 0, `/tmp/fork-ui-r5-e2e-verified.log`.
- Two-worker new-case repetitions: **4 pass in 9.3 s**, exit 0,
  `/tmp/fork-ui-r5-repeat.log`; each reports creates=1/retries=1/prompts=0.
- Focused seven files: **63 pass / 1590 assertions**, exit 0,
  `/tmp/fork-ui-r5-focused.log`. Persisted journal: **1 pass / 7 assertions**,
  exit 0, `journal.log` (same prefix). App typecheck exit 0, `types.log`.
- Full app: **2316 pass / 1 existing fail / 11340 assertions**, 19.53 s, exit 1,
  `/tmp/fork-ui-r5-all.log`. Untouched slash-popover.test.ts:94 still expects
  openai and receives chatgpt; this is not a green whole-repository claim.
- Whole E2E tsc exit 2 on existing include/composite/other-test errors,
  `/tmp/fork-ui-r5-e2e-types-final.log`; no diagnostics mention the new activation
  test or updated workspace test. Prettier and diff checks pass.

The first combined UI run was **19 pass / 1 fail**,
`/tmp/fork-ui-r5-e2e-final.log`: the workspace test expected the old message-only
text. It was not called a runtime flake or hidden; its exact assertion now requires
both code and message in the correct operation section. No timeout, skip or
original scope/identity/consent assertion was relaxed. The final run above passed.

## Actual Page And Native Sidecar

Used two visible Kettu terminals and reused the test terminal. Checked CDP9222
first: no listener, then started only the isolated credential-free stack:

```sh
# Repository root
FORK_REVIEW_ROOT=/private/tmp/opencode-fork-ui-r5 FORK_REVIEW_CONTROL=1 bun run --cwd packages/opencode script/validate-fork-review.ts stack
FORK_TEST_RENDERER=http://localhost:5199/ FORK_TEST_DIRECTORY=/private/tmp/opencode-fork-ui-r5/electron-project FORK_TEST_CONFIG=/private/tmp/opencode-fork-ui-r5/config/opencode/opencode.json FORK_TEST_SCREENSHOT=/tmp/fork-ui-r5-electron.png bun packages/desktop/scripts/validate-session-fork.ts
```

Own API/LLM/web/desktop supervisors: 9461/9462/9468/9469. Source API4199, Vite4479,
private opt-in controller4599, local synthetic SSE fixture4299. The native dev
sidecar is on 4298, renderer5199/CDP9222, target
`AB3192D9D3F378F497A430D3CEBF8842`. Read actual keybind overrides (none in this
private profile), did not assume persisted defaults or call display lease APIs.
Cold onboarding profile `d8320ea9-7c39-4a1c-8927-5505bd78e1a3`; backend log
`data/opencode/log/2026-12-08T211333.log` records 61 bundled migrations,
memory DB and version `1.18.74-dev.202612082106`. These are the API step's
already staged bundles, not a new backend build in this frontend-only repair.

After the UI edit, the script sent/received local synthetic messages, forked,
continued with silver-47 and inspected **2 nodes / 1 fork edge**, exit 0.
IDs `ses_ffe5da87ce0d1ffeWdu10q9Cl3` / `ses_ffe5da87cdfe3ffeRUyvqbrPwq`;
`/tmp/fork-ui-r5-electron.log`, screenshot viewed at `/tmp/fork-ui-r5-electron.png`.
The fixture log confirms requests with 2 and 4 messages. This is not the prior
real-model/private-gateway configuration and no paid model/ACP prompt was used.

Kettu browser_navigate actual4479/API4199 returned HTTP200. Own synthetic source
`ses_ffe5da87c39c3ffeE39XPaiHnr` and native fork
`ses_ffe5da87c3894ffe3eSfm2C6C4` rendered the source marker/assistant reply,
two-node family, solid edge, exact local source anchor and ready operation.
Checked desktop and 390x844 fit, screenshot and graph/details switching.
Safe IDs are in `/tmp/fork-ui-r5-browser.json`. Browser integration tests above
inspect the repaired failure form; these manual page checks use actual native
data rather than claiming mocked activation was a real vendor result.

Read API/LLM/desktop and native backend logs directly. Existing share-next
glm-4.7-free fixture model-directory errors and unpublished dev-plugin background
warnings remain; not called clean zero-error logs. No source chat, credentials,
provider config, raw adapter log or database is a deliverable.

## Limits And Handoff

Real Codex/Claude activation/independent continuation/restart and checkpoint
HTTP/no-journal/continuous-handback acceptance belong to the preceding engine/API
evidence. They were not rerun as paid/real vendor tests here. No new full backend
matrix, production package/build, all-provider/Pi/multimodal/signature guarantee,
cross-host endurance, 100/500/1000 complete performance or 10k/GPU claim. Preserve
peer upgrade, missing journal, private execution migration and materialization/
hash cost limits. Step 5 and independent review remain under Kettu, not manually
started here. No installer/store deliverable, branch switch, push or publication.
Own validation stack/process groups and terminals are stopped after inspection;
installed OpenCode and user-owned ACP clients are not selected or stopped.
