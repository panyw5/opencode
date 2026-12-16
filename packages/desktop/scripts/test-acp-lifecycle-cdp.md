# Isolated ACP lifecycle over Electron CDP

From the repo root, with workspace dependencies and the workspace Electron binary installed:

```sh
bun packages/desktop/scripts/test-acp-lifecycle-cdp.ts
# Exercise only the question with a 45-second turn deadline and a typed answer.
bun packages/desktop/scripts/test-acp-lifecycle-cdp.ts --fixed-deadline
# Verify that timed-out questions retain their options in a collapsed history card.
bun packages/desktop/scripts/test-acp-lifecycle-cdp.ts --timeout-history
# Queue another prompt before the active turn asks a question.
bun packages/desktop/scripts/test-acp-lifecycle-cdp.ts --queued-question
# Leave the same question unanswered and verify the queued turn proceeds after expiry.
bun packages/desktop/scripts/test-acp-lifecycle-cdp.ts --queued-question --timeout-history
# If both default ports are occupied, choose another unused loopback port explicitly:
bun packages/desktop/scripts/test-acp-lifecycle-cdp.ts --cdp-port=19224 --keep
```

The runner uses `127.0.0.1:9222` if it can bind it, otherwise `127.0.0.1:19222`. It refuses an occupied selected port and only attaches CDP to the pairing target carrying this run's nonce. It launches the workspace Electron binary as a small, hidden test host for the **real paired remote renderer**. It does not run the OpenCode desktop main process or its `predev` hook, reuse a window, or launch a public tunnel.

The source `serve` backend, gateway, and fallback provider each have a separate loopback port. The fixture creates its own Electron `userData` and `sessionData`, HOME/XDG directories, workspace, SQLite database, auth and Vite output under a new temporary directory. The child environment is allow-listed. No local advisor installation or model credentials are used; any native model request to the local sentinel fails the test. The runner stops its own children on exit and deletes temporary data unless `--keep` is set. `--keep` retains the fixture database, ACP trace, and logs, not running processes.

The runner exercises:

- Sending an ACP prompt from the composer and observing both the persisted reply and rendered reply.
- Answering the real MCP question and approving a read-only `project_task_list` MCP permission through the rendered docks.
- Calling the real remote abort route while each interaction is pending (the dock can hide the Stop control), checking idle status, an empty pending queue for the interaction, and exactly one `session/cancel` per stopped turn. The same session then accepts new prompts.
- Starting `gpt_pro_consult` explicitly in the background through the real MCP bridge. A deterministic stand-in for the desktop browser-bridge executor returns a running job. The paired renderer shows the consultation still running after the initiating ACP turn and a subsequent prompt finish. This checks observation of ongoing background work, not external provider execution or delivery of a completion notification.
