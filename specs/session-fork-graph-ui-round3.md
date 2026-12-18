# Session Graph UI: Round 3

2026-12-09. Workflow step 4 only, baseline `1f8f890aaf`, initially clean worktree.
Read approved plan/specification, review `art_01M9AXW3G62QFRFAS62GG0TY56` v3,
`session-fork-review-repair-handoff.md`, `session-fork-graph-api-round3.md` and
app/e2e/desktop/root AGENTS. Preserve the product repairs in `2a4db59632` and
checkpoint response fencing in `1f8f890aaf`; do not attribute them to this round.

## Scope And Files

No additional product defect was found during this UI revalidation. No production
logic, API/schema/SDK, dependencies, migrations or default behaviors were changed.
This round adds missing regression coverage and rechecks the existing repairs:

- `packages/app/e2e/session/session-graph-review.spec.ts`: extend passive details
  coverage with a failed revision, visible error and recoverable retry action,
  followed by a ready revision which clears the stale error/actions without
  changing selection. Retains preparing/ready, late old-response rejection and
  pending/admitted/unknown first-delivery checks. These response revisions are
  render fixtures, not a claim that an engine ready operation regresses to failed.
- `packages/app/src/context/session-graph-cache.test.ts`: fail page two during a
  soft status-driven rebuild. Verify the entire old safe snapshot remains,
  failure is visible, no automatic error loop occurs, and explicit retry rebuilds
  both loaded pages under one fresh version. Hard manual refresh remains redacting.
- `packages/app/src/components/session-graph/fork-draft.test.ts`: V2 conversion
  through the production prompt extractor preserves file references/line ranges,
  agent mentions and exact image bytes under the actual target directory.
- `specs/session-fork-graph-ui-handoff.md`: points to this latest revalidation.
  This file records current commands, results and remaining limits.

## Review Findings Rechecked

The existing provider-owned per-request CAS journal passed its persisted browser
unit test and the real delayed-A/unknown-B/reload/same-ID browser case. Late old
inspect/cancel/forget cannot rewrite a newer request. Existing multipage tests
retain expanded pages across status/title/archive/fork changes; the new failure
case checks safe-snapshot behavior as well. Graph/message before-user creation
both restore text/image drafts and leave target histories empty. Exact V2
inspection and draft conversion are separately tested, not presented as a new
main V2 conversation renderer. Selected operation details refresh passively and
reject old reads, independently rendering seed delivery and remote identity.
Header, command and recent-management entries work with sidebar metadata withheld
and still await the authorized owner lookup. Mobile help geometry remains fixed.

All existing scope, consent, idempotency and business assertions were retained.
No title-derived lineage, parentID fork, merge/reconnect, disk isolation, ACP ID
reuse, fallback strategy or automatic prompt submission was introduced.

## Commands And Results

App cwd `packages/app`:

```sh
bun test --preload ./happydom.ts src/components/session-graph/fork-draft.test.ts src/components/session-graph/model.test.ts src/components/session-graph/scope.test.ts src/context/session-graph-cache.test.ts src/context/global-sync/event-reducer.test.ts src/i18n/parity.test.ts
bun test --conditions=browser --preload ./happydom.ts ./test-browser/fork-journal.test.ts
bun run typecheck
bun test --preload ./happydom.ts ./src
bun x tsc --noEmit -p e2e/tsconfig.json
PLAYWRIGHT_BASE_URL=http://127.0.0.1:4479 PLAYWRIGHT_SERVER_PORT=4199 PLAYWRIGHT_WORKERS=1 bun run test:e2e -- session/session-graph.spec.ts session/session-graph-review.spec.ts session/session-graph-workspace.spec.ts --output=/tmp/fork-ui-r3-e2e-results
PLAYWRIGHT_BASE_URL=http://127.0.0.1:4479 PLAYWRIGHT_SERVER_PORT=4199 PLAYWRIGHT_WORKERS=2 bun run test:e2e -- session/session-graph-review.spec.ts --repeat-each=2 --output=/tmp/fork-ui-r3-repeat-results
```

- Focused six files: **50 pass / 0 fail / 1532 assertions**, exit 0;
  `/tmp/fork-ui-r3-focused.log`.
- Browser-condition persisted journal: **1 pass / 7 assertions**, exit 0;
  `/tmp/fork-ui-r3-journal.log`. App typecheck exit 0, `types.log` (same prefix).
- Original + review + workspace-fixture UI suites: **17 pass in 32.8 s**, exit 0;
  `/tmp/fork-ui-r3-e2e.log`. Ordinary source Vite, not a frozen production bundle.
- Review races/passive-state/draft/entry suite repeated with two workers:
  **10 pass in 17.2 s**, exit 0; `/tmp/fork-ui-r3-repeat.log`.
- Full app unit: **2312 pass / 1 existing fail / 11299 assertions**, 19.31 s,
  exit 1; `/tmp/fork-ui-r3-all.log`. Unmodified
  `components/prompt-input/slash-popover.test.ts:94` still expects openai and
  receives chatgpt. This is not an all-green repository claim.
- Whole E2E TypeScript project exit 2 on existing include/composite/other-test
  errors; `/tmp/fork-ui-r3-e2e-types.log`. No diagnostics mention the changed
  review test, cache test or new draft test. Production app typecheck passed.
- Prettier on changed TS and repository diff checks pass. No backend matrix,
  SDK generation, sidecar rebuild or new production build was needed for these
  test-only changes; the preceding API/repair handoff results remain prior evidence.

Initial validation mistakes are not counted as passes: the new cache test first
used explicit manual refresh, whose documented hard invalidation correctly drops
the page; corrected it to the intended soft status event rather than changing
production invalidation. The first browser invocation lacked sandbox local-port
access and attempted its auto-server on 3000; it did not run tests. Terminal runs
used the actual ready 4479 server. Bun's browser-test filter required the explicit
`./test-browser/...` path; its initial zero-test invocation was not a pass.

## Actual Page, Reply And Development Electron

Reused session terminals rather than accumulating watchers. Isolated harness:

```sh
# Repository root, only while checking this step
FORK_REVIEW_ROOT=/private/tmp/opencode-fork-ui-r3 bun run --cwd packages/opencode --conditions=browser script/validate-fork-review.ts server
VITE_OPENCODE_SERVER_HOST=127.0.0.1 VITE_OPENCODE_SERVER_PORT=4199 bun run --cwd packages/app dev -- --host 127.0.0.1 --port 4479 --strictPort
FORK_REVIEW_ROOT=/private/tmp/opencode-fork-ui-r3 bun run --cwd packages/opencode script/validate-fork-review.ts llm
```

API 4199 config/data paths are selected by the isolated harness; actual database
path in the logs is `/private/tmp/opencode-fork-ui-r3/data/opencode/opencode-local.db`.
Local SSE model fixture 4299 returns synthetic silver-47. Sent a real HTTP prompt,
verified that assistant text, previewed and explicitly confirmed context-seed to
native. Source `ses_ffe5da98f521fffe2SFr08JcM9`, branch
`ses_ffe5da98f515fffeiLY0BwvesC`, directory `root/project`. Safe summary:
`/tmp/fork-ui-r3-browser.json`. This proves local transport/UI plumbing, not model
reasoning or a real ACP/advisor negotiation. No paid adapter was invoked.

Kettu browser_navigate actual 4479/API4199 returned HTTP 200. Opened current family:
two nodes/one solid fork edge, explicit native-reference strategy/precise local
anchor and independent "waiting for the first input" detail. At 390x844, fitted
both nodes and checked screenshot plus help rectangles: keyboard help ends at
780.203125, legend begins at 780.203125 and ends at 827 CSS px, without overlap.
The review suite checks graph/details switching and the phone geometry too.

Before Electron work, CDP9222 identified the existing dev renderer at
`http://localhost:5199/index.html`, target `08C211739CFA0513EC6931D2E8F87592`.
Read actual keybind overrides. The current embedded sidecar 55298 has no local
fixture provider, so it was not reconfigured or used for a paid prompt. Temporarily
navigated only the dev renderer to the isolated source UI; inspected **2 nodes /
1 edge / seed pending**, captured and viewed `/tmp/fork-ui-r3-electron.png`, then
returned it to its original 5199 page. This is post-edit source-UI verification in
development Electron, not a newly rebuilt/accepted embedded sidecar. Never called
browser display acquire/update/release and never quit the installed OpenCode.

Read `/tmp/fork-ui-r3-{server,llm,web}.log` directly. Two old noReply fixture model
messages produced existing share-next ProviderModelNotFoundError for
opencode/glm-4.7-free; the assertions and local fixture reply still passed.
An exploratory wrong `/fork/preview` path hit the server's existing web fallback;
corrected to `/fork-preview`. Preview of an unanswered noReply user turn correctly
returned UNSAFE_ANCHOR. The successful final seed uses a completed fixture reply;
no gate was loosened to make the browser probe pass.

## Handoff And Limits

This round does not rerun step 5 real Codex/Claude/import/consultation continuation,
latest checkpoint cross-process revocation races, full scale/performance suites,
authenticated Pi, real multimodal/signature variants, cross-host endurance or
10k+/GPU. Preserve their prior evidence and remaining limits, including checkpoint
materialization costs and explicit peer-upgrade requirements. New failed-status
and seed render checks are fixtures, not claims of injected real ACP failures.
Step 5 should use latest rebuilt sidecars for its next actual-context acceptance;
independent review remains Kettu's later step, not started here.

No installer/store/package deliverable was produced. Only this round's tests and
project handoff are committed on the existing branch. No branch switch, push or
publication. Own API/Vite/local-fixture terminals are closed after verification;
the existing development Electron and installed applications are left untouched.
