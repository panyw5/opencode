# Fork Validation: Round 5

2026-12-09. Assigned branch, baseline `8c743c356e`, initially clean. Read root,
backend/test/app/E2E/desktop AGENTS and the three round-5 handoffs. This is the
workflow's validation step, not independent code approval or a release.
Outcome: **validation passed**, within the measured scope and explicit residual
test/environment limits below. No new blocking regression was found.

## Repair Coverage

Validated the returned repairs, without changing production behavior:

- `8a1f977f8d`: negotiated release of only independently acquired identities;
  actual persistent channel strict-load/retention before ready; structured Codex
  writer refusal; no-input conflicts for synchronous/asynchronous HTTP input.
- `c71b46cbd5`: omit unavailable checkpoint journals on the actual HTTP wire,
  rather than encoding undefined as null. Continuous reconciliation after a
  verified-prefix handback must continue across replica restart.
- `8c743c356e`: persisted activation/release codes remain visible after form
  reload; explicit retry uses the same operation, no substitute or prompt.

New file `packages/opencode/script/validate-fork-checks.ts` is a sequential
validation coordinator with per-command logs, elapsed time, exit codes and JSON
summaries. Its short entry points avoid a damaged long terminal paste. It does
not silently rerun failed commands or classify known failures as successful.
No dependency/schema/API/SDK/product implementation was changed in this step.

## Commands

All paths below are from repository root. The coordinator contains the exact
26 backend files, seven focused app files, five UI files, individual real test
commands and environment. Its `verify` mode continues collecting every result;
it exits 1 if any command fails, including the two existing failures below.

```sh
bun packages/opencode/script/validate-fork-checks.ts checks
bun packages/opencode/script/prepare-fork-validation.ts /private/tmp/opencode-fork-v5-check /Users/lelouch
bun packages/opencode/script/validate-fork-checks.ts build
env FORK_REVIEW_ROOT=/private/tmp/opencode-fork-v5-check-fixture FORK_REVIEW_CONTROL=1 FORK_REVIEW_NO_DESKTOP=1 bun run --conditions=browser packages/opencode/script/validate-fork-review.ts stack
env FORK_TEST_ROOT=/private/tmp/opencode-fork-v5-check ELECTRON_EXEC_PATH=/private/tmp/opencode-fork-v5/electron-runtime/Electron.app/Contents/MacOS/Electron bun packages/opencode/script/validate-fork-live-stack.ts
bun packages/opencode/script/validate-fork-checks.ts verify
bun packages/opencode/script/validate-fork-checks.ts desktop
bun run --cwd packages/opencode typecheck
```

The stack commands ran in reused Kettu terminals; stdout/stderr were retained in
`/tmp/fork-v5-{fixture-stack,live-stack}.log` and the roots' own service logs.
Fixture startup disables its second Electron. Preflight found no development
Electron/9222, and the owned live supervisor refused preexisting service ports
and checked the API's private HOME before proceeding. At most three terminal
tabs were used; the fixture tab was then reused for desktop/type checks and
closed. No installed OpenCode or user-owned adapter client was selected or quit.

Private credentials/config were copied only to temporary 0600 files. All test
sessions and source/target directories are isolated. Actual providers used the
configured native model, Codex ACP **2.5.0**, Claude ACP **0.101.0**, locked SDK
**0.21.0**. Fixture4299 supplies synthetic SSE only for UI contract tests; it is
not used to claim real-model context independence.

Initial long terminal paste did not execute. The coordinator's first launch
also failed on an unsupported Bun stderr option before any test ran. Corrected
it to use a shared numeric log descriptor, then reran. These setup errors are
not product failures or passing test runs. Final coordinator typecheck/format
and diff checks passed. Generated models-snapshot build drift was restored to
the initially clean baseline, not committed.

## Regression Results

Logs and summaries use `/tmp/fork-v5-` prefixes:

| Check                                                   | Actual Result                                                  | Log                                       |
| ------------------------------------------------------- | -------------------------------------------------------------- | ----------------------------------------- |
| Backend, 26 files                                       | 316 pass / 1 existing skip / 0 fail / 3544 assertions, 84.34 s | `backend.log`                             |
| App, seven focused files                                | 63 pass / 1590 assertions                                      | `app-focused.log`                         |
| Durable request journal                                 | 1 pass / 7 assertions                                          | `journal.log`                             |
| Backend/app/SDK/desktop typecheck                       | All exit 0                                                     | `types-{opencode,app,sdk-js,desktop}.log` |
| Final coordinator-inclusive backend typecheck           | Exit 0                                                         | `types-final.log`                         |
| Graph/review/workspace/revocation/activation UI         | 20 pass, 44.7 s                                                | `e2e.log`                                 |
| Both activation UI cases, three repetitions/two workers | 6 pass, 13.3 s                                                 | `activation-repeat.log`                   |
| Held authorized-list revocation, three repetitions      | 3 pass, 6.9 s                                                  | `revocation-repeat.log`                   |
| Whole app                                               | 2316 pass / 1 existing fail / 11340 assertions, 19.14 s        | `app-all.log`                             |
| Whole E2E TypeScript project                            | Exit 1; existing include/composite/unrelated-test errors       | `e2e-types.log`                           |

The app failure is untouched `slash-popover.test.ts:94`, expected `openai`,
received `chatgpt`. No E2E diagnostic names activation/revocation/graph-workspace
files. These failures remain failures; this is not a green whole-repository
claim. `checks-summary.json`, `build-summary.json`, `verify-summary.json` and
`desktop-summary.json` retain individual command exits.

Backend coverage includes twelve independent SQLite phases, migration/legacy
handling, source deletion, authorization/revocation/ownership fences, v2,
signed/tool/instruction snapshots, message pagination, uncertain seed admission
and disconnects. New protocol assertions observe a delayed close gate, retained
post-ACK writer lease, exact strict-load/prompt PID equality, no premature ready,
source/collision protection and same-ID explicit recovery. Both actual HTTP
input paths return structured 409 without sending input when another writer
owns the target; graph/capability/operation reads do not activate it.

## Real Context And Sync

**Six of six Codex branches immediately continued**, with no artificial
activation wait, automatic prompt retry, or replacement identity: two ordinary
forks and two groups of two overlapping forks/first prompts. Ordinary branches
recall `amber-73`, exclude later source-only `coral-29`, learn their own
`indigo-81`, and continue after source archive/delete. Concurrent branches
immediately recall their prefix, use distinct remote IDs, and exclude later
source additions after deletion. All outcomes, not just successful ones, are
retained. Logs `codex-{1,2}.log`, `concurrent-{1,2}.log`; per-run marker reports
`/private/tmp/opencode-fork-v5-check/live-{codex-1,codex-2,concurrent-1,concurrent-2}.json`.

Claude, native-copy and explicit native context-seed also passed actual prefix,
independence, branch-token and source archive/delete checks (`claude.log`,
`native.log`, `native-seed.log`). This round's actual backend log contains
release request/ACK then persistent-channel activation, and no activation-busy
or unknown server-500 regression during these ready continuations. Background
`share-next` external-model directory warnings remain visible in raw logs; no
zero-error-log claim is made.

Actual additional checks, all exit 0:

- `sync.log`: two HTTP/SSE processes and independent SQLite databases,
  **SYNC_PASS**, root `/private/tmp/opencode-fork-sync-HY0hng`. Detach exclusion
  survives restart; unrelated sessions/forks continue; stale grants cannot
  overwrite local history; divergent return is refused with both histories
  preserved; clean verified-prefix 10+7-batch return preserves three local
  noReply inputs. Authority update, replica restart and another authority
  update all reach the graph. Source deletion/authority restart/offline changes
  remain covered. Result family 4 nodes / 3 edges. Both server logs were read:
  expected prefix conflict, successful reconciliation, **no invalid checkpoint**.
  These persistence/network inputs are not model reasoning or a third host.
- `import.log`: separately created external Claude session discovered/imported,
  forked to a different remote ID; actual answer `ochre-16 / UNKNOWN` proves
  source prefix retained and later source additions excluded.
- `attachment.log`: real text-file context and actual `plum-58` answer;
  empty-before/exact-after anchors, source deletion, transfer copy and move
  preserving identity/restricted source boundary all pass.
- `consult.log`: real Codex CLI consultation projection remains unchanged and
  read-only; independent native seed answers `jade-62`; 1 pass / 7 assertions.
  This is not a substitute for the real ACP-native tests above.
- `repair-live.log`, `repair-restore.log`: actual Codex/Claude empty ACP seeds
  explicitly fail `ACP_EMPTY_SESSION_UNRESTORABLE`, retry preserves the same
  target/remote IDs, cancel succeeds. No probe first prompt, silently reused
  source ID, native substitute or copied-chat-as-native claim.

## Restart And Desktop

Rebuilt/staged both sidecars before launch: `build.log` records **61 migrations**,
Bun smoke version `1.18.74-dev.202612082125`, and successful Node build.
Development-enabled frozen web build passed in **19.67 s**, `build-web.log`,
with existing large-chunk warnings. This is not a packaged installer/release.

Actual rebuilt Node sidecar4292 was exercised through the isolated development
Electron5192/CDP9222. `desktop` coordinator mode called
`packages/desktop/scripts/validate-session-fork.ts`, sent/received real model
messages, verified `silver-47`, and observed **2 nodes / 1 fork edge**. Read
effective keybind overrides (`{}`), own backend logs and viewed
`/tmp/fork-v5-electron.png`. Actual Node PID20915 private onboarding profile
`b70f68ce-b537-428f-b924-b84adaecb1e6` logged bundled 61 migrations and memory DB.
The Node memory fixture is not claimed as on-disk restart persistence.

Kettu browser4472/API4192 returned HTTP200 for this round's actual Codex target
`ses_ffe5da870cae3ffe454vF9VngQ`. Inspected its actual replies and 2-node family,
deleted-source placeholder, one fork arrow, ready operation and remote-tail
anchor. Checked 1280x900 and 390x844 graph/details switching and screenshots.
No browser display acquire/update/release call was used.
After restart, Kettu navigation again returned HTTP200, rendered the actual
post-restart answer, and both API and UI confirmed 2 nodes / 1 edge with the
same ready fork and deleted source.

The owned stack was stopped after all writers/runners finished; its service
ports were confirmed closed, then restarted against the **same persistent Bun
SQLite root**, backend20532 to backend28117. Append-only logs preserve both
start markers. Resume command:

```sh
bun packages/opencode/script/validate-fork-checks.ts resume
```

Restart results are recorded separately in `resume-summary.json` and
`restart-{codex-1,codex-2,concurrent-1,concurrent-2,claude,native,native-seed}.log`.
**All seven commands exited 0**: all six Codex branches strictly retained their
original remote IDs and actually recalled prior root context; ordinary Codex
and Claude/native/native-seed branches also recalled their own `indigo-81`.
All source sessions had already been deleted. No replacement session or
automatic resend was used. The round-4 activation regression did not recur.

## Performance

Real SQLite/API, six isolated directories, 3200 total metadata nodes, seven
sequential full metadata queries per shape/size. Browser tests use real network,
pagination, layout/culling, zoom and search, not just pure-layout timing.

| Shape | Nodes | API Median / Max ms | UI First / Full ms | Zoom / Search ms | Rendered |
| ----- | ----: | ------------------: | -----------------: | ---------------: | -------: |
| Wide  |   100 |         18.9 / 21.4 |     967.7 / 1090.3 |      29.8 / 27.9 |       18 |
| Wide  |   500 |         53.9 / 57.6 |     978.8 / 1608.4 |      19.7 / 35.9 |       18 |
| Wide  |  1000 |         92.6 / 97.2 |     973.0 / 2249.6 |      24.2 / 41.0 |       18 |
| Deep  |   100 |         28.0 / 30.0 |     946.2 / 1078.2 |      23.7 / 32.4 |       13 |
| Deep  |   500 |         65.3 / 86.6 |     970.2 / 1593.3 |      20.1 / 30.2 |       13 |
| Deep  |  1000 |       118.0 / 127.2 |     949.0 / 2247.5 |      23.2 / 31.5 |       13 |

`performance.log`, `scale-e2e.log`: **6 pass**, 13.5 s. Screenshots and measurement
attachments remain in `/tmp/fork-v5-scale-e2e`. Full means loaded metadata, not
all offscreen nodes rendered. Empty-message graph creation is not a giant-chat
or 10k+ performance guarantee.

`pressure.log`: thousand-node reader while another directory continuously forks,
plus actual empty-ACP failure/native-seed consent UI, both repeated twice:
**4 pass**, 29.7 s. Reader first/full 2959/5232 ms then 6969/9007 ms; writer
progress 1 to 76 and 176 to 251, respectively. No starvation under this measured
load; not a latency SLA. Coordinator verified `PRESSURE_CLEANUP` for its own
writer/runner. Output `/tmp/fork-v5-pressure-e2e`.

## Limits And Review Handoff

This step's acceptance is bounded to the current implementation and measured
environment, not independent approval. Review should still examine retained
channel lifecycle/eviction, close ownership/collision protection, same-ID
recovery and missing-journal wire/verified-prefix invariants.

Long/signed/tool/instruction histories, v2-only anchors, subagent edges, uncertain
first prompt and provider-disconnect ordering are explicit unit/protocol/UI
fixtures. No new huge provider-history or binary/image/multimodal universality
test, Pi/each installed adapter guarantee, third-host endurance, GPU or 10k+
claim. Unsupported native ACP and unknown remote outcomes remain explicit;
private execution state cross-service migration and divergent history remain
refused. Existing full-app/E2E type gaps and background share/plugin warnings
are not hidden. No merge, arbitrary rewiring, title-inferred old lineage,
recursive fork deletion or automatic disk isolation was introduced.

Safe evidence delivery will contain selected command logs, marker-only JSON,
filtered lifecycle/reconciliation lines and PNG screenshots, not configuration,
authentication, databases, raw provider/server logs or browser traces. No branch
switch, push, publication or independent-review session is started here.

Final delivery: `/tmp/opencode-fork-v5-check-evidence.tar.gz`, **65 explicitly
selected files**, including six scale PNGs and the inspected Electron PNG.
Text entries were checked against actual private config/auth secret values
without printing those values: `EVIDENCE_SECRET_SCAN_PASS`. Archive contents
were enumerated. Raw append-only server logs remain at the private roots for
local review, not delivery.

All three owned terminal tabs are closed; `terminal_list` is empty. No listeners
remain on live4192/4472/5192/4292/9222, fixture4199/4479/4299/4599, or sync
4096/56024. ACP test processes have exited; the unrelated user client was not
stopped. Formatting, final backend typecheck and `git diff --check` passed.
