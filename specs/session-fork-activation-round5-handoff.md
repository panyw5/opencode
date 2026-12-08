# Fork Activation Repair: Round 5

## Scope and Evidence

Baseline: `6b25911a2f`, branch
`kettu/userslelouchappsopencodeopencode-acp-cha`. This repairs the returned
Codex ACP activation lifecycle defect, not the already implemented graph or its
previous scope/revocation fixes. No SDK upgrade, native-fork fallback, source
remote-ID reuse, prompt replay, commit amendment, push, or publication.

The round-4 failed operation `fork_3a13ded2-b00d-4d99-9b87-820134163871`
was inspected read-only before implementation: ready, target
`ses_ffe5da8ba625bffe2ZI2oupcyB`, independent remote ID
`01a25745-a4d8-7713-881f-9ca28c381506`. No historical operation was rewritten.

Installed Codex ACP 2.5.0 advertises `sessionCapabilities.close`; locked SDK
0.21.0 provides `closeSession`. Adapter source awaits `threadUnsubscribe` in
that operation. The old client only terminated the adapter process.
An intermediate repair waited for both disposable clients' close ACKs, but
real immediate concurrent activation still failed **2/2** with typed
`ACP_ACTIVATION_BUSY` (no input sent). Therefore ACK alone was demonstrably not
a sufficient handover barrier. It does not establish an orphan-process root
cause. This failed experiment is retained, not counted as a pass.

## Implementation

- `packages/opencode/src/agent-backend/acp-client.ts`: track only successfully
  acquired/new independent identities; negotiate close and await ACK with a
  bounded 5-second deadline before process teardown. A failed close is not
  automatically repeated. Rejected/reused/colliding identities are never closed.
  Recognize structured `thread_active_writer` independently of English text,
  preserving `AcpSessionBusy` and its reason code before prompt admission.
- `packages/opencode/src/session/fork-remote.ts` and `fork.ts`: creation process
  releases its own independent target, then the real persistent channel performs
  fresh-process strict load of that exact ID. It is retained for continuation,
  rather than closing a restore probe and starting a third writer. Only actual
  channel activation permits `remote-restored` and ready. Failure disposes only
  the target's channel, preserves its remote ID, and records a retryable known
  failure. `ACP_RELEASE_UNCONFIRMED`, `ACP_ACTIVATION_BUSY`, and explicit empty
  ACP seed restore errors remain actionable; retry never creates another ID.
- `packages/opencode/src/agent-backend/channel.ts`: shared persistent activation
  through the existing service/memoMap, with injected layers preserved in tests.
  Loading a busy session produces a no-input `ForkError`, not an unknown 500.
- `packages/opencode/src/server/routes/instance/httpapi/handlers/session.ts`:
  authorized asynchronous input preactivates a ready fork channel before 204,
  so initial writer refusal returns the already declared structured 409 with
  `forkID`. Sync input uses that same declared error. Public error shape remains
  the existing SDK-visible `SessionForkError`; SDK typecheck passes without
  generated API shape changes.
- `packages/opencode/test/fixture/acp-agent.mjs`,
  `test/agent-backend/acp-client.test.ts`, `test/session/fork-acp.test.ts`, and
  `test/server/httpapi-session-graph.test.ts`: controlled delayed creation close,
  post-ACK retained writer lease, exact load/prompt PID equality, release failure
  and explicit same-ID recovery, refused initial activation never ready,
  source/collision close protection, and both HTTP input paths after eviction.
  Existing uncertain-first-prompt/seed disconnect regressions remain passing.
- `packages/opencode/script/validate-fork-activation.ts`: opt-in real concurrent
  creation/immediate-first-prompt, source deletion, and restart acceptance.
  Settled results retain every failure. No prompt retry or timing sleep.

The source's permission/tool/task handles are not transferred. The target's
channel constructs its own controller, transcript, permissions, tools, lease,
and pool entry. Ordinary idle eviction/process limits still apply; readiness
is not a permanent writer reservation across eviction, process failure, or
another external client's ownership.

## Commands and Results

From `packages/opencode`:

```sh
bun test --timeout 40000 test/session/graph.test.ts test/sync/graph-scope.test.ts test/storage/session-fork-migration.test.ts test/server/httpapi-session-graph.test.ts test/server/httpapi-sync.test.ts test/server/workspace-routing.test.ts test/session/fork.test.ts test/session/fork-acp.test.ts test/session/lineage.test.ts test/session/code-mode-state.test.ts test/session/instruction-state.test.ts test/session/messages-pagination.test.ts test/session/input.test.ts test/sync/index.test.ts test/v2/session-message-updater.test.ts test/server/httpapi-workspace.test.ts test/server/httpapi-workspace-routing.test.ts test/agent-backend/acp-client.test.ts test/session/channel.test.ts test/session/external.test.ts test/sync/lineage-reconciliation.test.ts test/sync/checkpoint-process.test.ts test/control-plane/workspace.test.ts test/storage/db-hardening.test.ts test/bus/bus-effect.test.ts test/server/httpapi-proxy-body.test.ts
bun run typecheck
```

Final matrix: **316 pass / 1 existing skip / 0 fail / 3379 assertions**, 81.10 s;
`/tmp/fork-r5-backend-final.log`. Final focused 3 files: **38 pass / 0 fail /
281 assertions**, 14.57 s; `/tmp/fork-r5-retained-focused-final.log`.
Backend, app, SDK, and desktop typechecks passed; logs
`/tmp/fork-r5-backend-types-final.log`, `/tmp/fork-r5-app-types-final.log`,
`/tmp/fork-r5-sdk-types-final.log`, `/tmp/fork-r5-desktop-types-final.log`.
Prettier and diff checks were run on the changed files.

The final matrix includes migrations, lineage replay, independent branches,
source deletion, checkpoint handoff/revocation/TOCTOU, signed history,
attachments, exact before/after anchors, v2 state, and uncertain seed delivery.
It is not a claim that the whole repository or whole app suite is green.
The previous app slash-popover failure and E2E project-typecheck issues were
not changed or silently reclassified; that full app suite was not rerun here.

From repository root, the same single visible terminal was reused:

```sh
SKIP_REMOTE_WEB=1 bun run --cwd packages/desktop predev
NODE_ENV=development VITE_OPENCODE_SERVER_HOST=127.0.0.1 VITE_OPENCODE_SERVER_PORT=4192 bun run --cwd packages/app build --outDir /private/tmp/opencode-fork-v5/web
ELECTRON_EXEC_PATH=/private/tmp/opencode-fork-v5/electron-runtime/Electron.app/Contents/MacOS/Electron FORK_TEST_ROOT=/private/tmp/opencode-fork-v5 bun packages/opencode/script/validate-fork-live-stack.ts
```

Both Bun and Node sidecars rebuilt with 61 migrations. Final backend health
version: `1.18.74-dev.202612082045`; logs
`/tmp/fork-r5-build-retained.log`, `/tmp/fork-r5-web-dev-build.log`.
Initial Electron launch failed because the dependency had no runtime installed.
Used the locally cached, matching Electron 41.2.1 ZIP extracted under the private
test root, without editing installed applications or repository dependencies.
The resulting initial connectivity failure sent no model input and is retained
in `/tmp/fork-r5-codex-normal1.log`. Initial production-mode preview pointed at
its own origin and produced HTML/API errors; rebuilding a development-mode
bundle corrected it before functional browser acceptance.

Real tests use private 0600 credentials/config under
`/private/tmp/opencode-fork-v5`, never printed or packaged. Prefixes are synthetic
acceptance markers. From `packages/opencode`, with
`FORK_TEST_ROOT=/private/tmp/opencode-fork-v5` and
`FORK_TEST_URL=http://127.0.0.1:4192`:

```sh
FORK_TEST_REPORT=/private/tmp/opencode-fork-v5/live-codex-final1.json bun script/validate-fork-live.ts codex
FORK_TEST_REPORT=/private/tmp/opencode-fork-v5/live-codex-final2.json bun script/validate-fork-live.ts codex
FORK_TEST_REPORT=/private/tmp/opencode-fork-v5/activation-concurrent-final1.json bun script/validate-fork-activation.ts
FORK_TEST_REPORT=/private/tmp/opencode-fork-v5/activation-concurrent-final2.json bun script/validate-fork-activation.ts
FORK_TEST_REPORT=/private/tmp/opencode-fork-v5/live-claude-final.json bun script/validate-fork-live.ts claude
```

Final Codex 2.5.0: **6/6 independent branches immediately continued**: 2 ordinary
and 2 groups of 2 overlapping forks/prompts, no artificial activation wait,
automatic retry, or new-session fallback. Every branch recalled `amber-73`,
did not learn source-only `coral-29`, and continued after source archive/delete.
Ordinary branches also learned and recalled their own `indigo-81`.
Real Claude ACP 0.101.0 passed the same prefix/isolation/source deletion test.
Logs: `/tmp/fork-r5-codex-final{1,2}.log`,
`/tmp/fork-r5-concurrent-final{1,2}.log`, `/tmp/fork-r5-claude-final.log`.

The concurrent harness initially assumed POST fork returned its summary, contrary
to the intentionally preserved legacy payload. It created 2 targets but sent no
target prompt before its own failure. Corrected the harness to read the GET
summary; retained `activation-concurrent-initial-harness-error.json`. The next
ACK-only implementation's **real 2/2 busy failures** are separately retained as
`activation-concurrent-ack-only-failed.json`, not mislabeled as a harness error.
Earlier fixture setup failures (omitted ACP target selection, repeated fixture
remote IDs, and expectations invalidated by retained activation) were fixed in
the tests, without deleting cases or changing them to accept bad behavior.

## Restart, UI, and Remaining Boundaries

Stopped only the owned validation stack and confirmed the recorded ACP children
of backend PID78568 (80905, 81288, 82366, 82662) had exited. Restarted with the
same SQLite/config root as backend PID85345. Re-ran each of the five live commands
above with `--resume` and the same report path. **All 6 Codex branches and the
Claude branch passed strict same-remote-ID restore plus actual context recall**,
after their sources had already been deleted. Ordinary branches recalled both
`amber-73` and `indigo-81`; concurrent branches recalled `amber-73`. No replacement
remote sessions or synthetic noReply answers. Logs:
`/tmp/fork-r5-restart-codex{1,2}.log`,
`/tmp/fork-r5-restart-concurrent{1,2}.log`, `/tmp/fork-r5-restart-claude.log`.
The append-only backend log preserves each own PID/start marker and all phases.

Latest rebuilt Node sidecar on 4292 was exercised via the verified development
Electron renderer on 5192/CDP9222, using:

```sh
FORK_TEST_RENDERER=http://localhost:5192/ FORK_TEST_DIRECTORY=/private/tmp/opencode-fork-v5/electron-final-project FORK_TEST_CONFIG=/private/tmp/opencode-fork-v5/config/opencode/opencode.json FORK_TEST_SCREENSHOT=/tmp/fork-r5-electron-final.png bun packages/desktop/scripts/validate-session-fork.ts
```

Actual `silver-47` recall, 2 nodes/1 edge, received messages, and screenshot were
checked directly. Effective keybind overrides were read as `{}`. CDP info and
backend logs were read, not delegated to the user. No display lease API was used.
Kettu `browser_navigate` opened web4472/API4192 with HTTP200, actual Codex branch
messages, a live branch plus deleted source placeholder, and 2-node/1-fork edge.
Checked graph/details at 1280x900 and 390x844, including the actual remote-tail
anchor and ready operation. No frontend production files were modified.

Other real providers, Pi authentication, empty ACP seed restore support,
multimodal/signature universality, 10k+/GPU performance, third-host failures,
and long-duration faults were not newly validated in this repair. Previous
round-4 evidence remains explicitly previous evidence. Close unsupported by an
adapter remains unsupported, not a fabricated protocol guarantee. A genuine
external writer or release deadline can still prevent activation: return a
no-input structured conflict/failed recoverable operation; explicit retry keeps
the same remote identity. Once prompt delivery may be unknown, no retry is added.
The next workflow verification/review must inspect these boundaries and the
shared-runtime channel handover; this implementation step does not start or
skip those workflow stages itself.

## Cleanup and Delivery

Only one visible terminal was opened and reused throughout this round. It is now
closed; `terminal_list` is empty. Verified no listeners on
4192/4472/5192/4292/9222. Verified the final owned backend/launchers
85345/85388/85389 and its recorded ACP children 86531/86569/86570/86742 had exited.
The installed OpenCode application and user-owned ACP clients were not stopped.
Generated models-snapshot build drift was restored, not committed.

Safe evidence bundle: `/tmp/opencode-fork-r5-evidence.tar.gz`. It contains only
explicitly selected regression/type/format/live-test logs, synthetic-marker
reports (including the two failed preliminary experiments), a filtered lifecycle
log, and the checked final Electron PNG. No configuration, auth, database,
runtime binaries, raw provider/backend logs, browser trace, or credentials.
Full raw append-only owned backend/desktop logs remain at the private test root
for the following verification stage to inspect locally.
Archive contents were enumerated (27 entries) and text entries scanned against
the actual test configuration/auth secret values without printing those values:
`EVIDENCE_SECRET_SCAN_PASS`. The archive is an evidence deliverable, not a build.
