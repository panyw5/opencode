# External Agent Backends

The external advisor tools (`codex_consult`, `claude_consult`, `grok_consult`,
`dsh_consult`, `pi_consult`, `cline_consult`, `droid_consult`, `qoder_consult`,
`antigravity_consult`, `devin_consult`, `kiro_consult`, `vibe_consult`, `codebuddy_consult`,
`copilot_consult`) share one boundary:

```text
Session / UI
  -> external session projection and intervention
  -> AgentBackend (validated input, normalized events and metadata)
  -> ACP | native RPC | CLI JSON
```

OpenCode's built-in agents still use its own model/tool loop. Browser-based
GPT Pro and the standalone Hermes/GenericAgent servers are separate integrations.

Mentioning an external CLI/ACP advisor (such as `@codex`) in a session adds
guidance for the current agent to use the corresponding consult tool. The current
agent composes the prompt and selects the context to share; the mention itself
does not start the advisor or forward the message. For an ACP session, the tool
must be exposed to its current agent through the bridge described below.

## Configuration

Add `agent_backends` to your project's `opencode.json` or global configuration.
Omitting an advisor keeps its existing implementation: Pi uses native RPC;
the other advisors use their existing CLI JSON runners. Existing
`external_agents` and `pi` enable switches still apply.

```json
{
  "external_agents": { "claude": { "enabled": true } },
  "agent_backends": {
    "claude": {
      "type": "acp",
      "command": ["/absolute/path/to/your-acp-adapter"],
      "permission": "ask"
    },
    "codex": { "type": "cli-json" },
    "pi": { "type": "native-rpc" }
  }
}
```

`command` is a nonempty argv array, never shell text. Install your chosen adapter
through the configuration panel or supply an existing executable's arguments.
Opening settings or loading project configuration never installs packages.
Optional ACP fields are `env` (environment overrides), `model`, `mode`, and
`permission` (`ask`, the default, or `deny`). Commands and environment values are
explicit trusted configuration. Desktop CLI binary/config-home settings do not
rewrite the ACP command; supply adapter-specific environment/configuration there.

The `model` tool parameter overrides the configured ACP model. Model and mode
selection use advertised session config options, with legacy ACP model/mode
methods as a fallback. Unsupported selections fail rather than being ignored.
DSH's CLI-specific tool parameters cannot be used with ACP; configure your
adapter through `command`/`env` instead. DSH CLI defaults apply only to CLI JSON.

### Built-in CLI ACP commands

In **Config > External Agents**, choose **ACP** and **Existing installation / custom command**
to use the prefilled command. Install the CLI separately on the backend machine if needed,
then choose **Save and enable backend**. The connection test does not send a model prompt.

| Agent         | Command                                       | Backend sign-in                                                                                        |
| ------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Cline         | `["cline", "--acp"]`                          | `cline auth` or an advertised ACP login method                                                         |
| Factory Droid | `["droid", "exec", "--output-format", "acp"]` | `droid login` or `FACTORY_API_KEY` in the backend environment                                          |
| Qoder CLI     | `["qodercli", "--acp"]`                       | `qodercli login` with the same configuration directory as the ACP process                              |
| Antigravity   | `["agy", "acp"]`                              | Sign in to Antigravity on the backend machine (see `https://antigravity.google/docs/cli/reference.md`) |
| Devin         | `["devin", "acp"]`                            | `devin auth login` or `WINDSURF_API_KEY` in the backend environment                                    |
| Mistral Vibe  | `["vibe-acp"]`                                | `vibe --setup` or `MISTRAL_API_KEY` in the backend environment                                         |
| CodeBuddy     | `["codebuddy", "--acp"]`                      | Run `codebuddy` and sign in with `/login` on the backend machine                                       |
| Copilot       | `["copilot", "--acp"]`                        | `copilot login` or `COPILOT_GITHUB_TOKEN` in the backend environment                                   |

The executable must be on the backend's `PATH`, or you can provide an absolute path.
An unauthenticated Droid may return an authentication error before advertising any login methods;
complete sign-in on the backend and try again.

## Managed Installation

Config > External Agents exposes transport selection, reviewed adapter releases,
installation confirmation, version selection, connection tests and authentication
guidance. Claude, Codex, Pi, Cline, Droid, Qoder and Devin have pinned npm recipes in
`catalog.ts`; DSH, Grok and Antigravity use existing/custom ACP commands. Managed Devin runs
the `devin` npm launcher (`bin/devin.js`) with `acp`; the launcher resolves the
platform binary from its optional dependencies. Managed Qoder uses the official
`@qoder-ai/qodercli` package with `--acp`. The managed Droid release follows the
[ACP Registry](https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json):
it runs `droid exec --output-format acp-daemon` with Droid's automatic updates disabled.
The catalog is reviewed and
append-only: an online registry or project cannot supply executable install steps.

Installations live under the connected backend's data directory in
`agent-backends/versions/<advisor>/<version>`. npm is invoked without a shell,
with lifecycle scripts disabled and the root package's integrity checked against
the reviewed SHA-512 value. Transitive resolutions are recorded in each version's
package-lock. Node.js >=22 and npm are prerequisites; Pi also needs its CLI.

Install/remove operations require a short-lived, one-use confirmation token
bound to an exact action, adapter and release. Installation never enables ACP.
The exact draft must pass an ACP/session connection test before the UI enables
it. A separate explicit consent is required to send a model test prompt.

Older reviewed releases remain available for side-by-side installation and
rollback by selecting and testing that version before enabling it. Uninstallation
never removes global CLIs or account credentials. Filesystem locks coordinate
multiple sidecars; runtime leases prevent deletion while a managed version is in
use. The `managed` configuration reference resolves on the target backend rather
than trusting a saved absolute path from another machine.

Browser-based ACP authentication can be initiated explicitly on a local backend.
Environment/terminal methods and remote login display guidance and must be
completed on the target machine. A successful handshake does not prove that an
account has credits; only the optional message test exercises a model request.
Adapter management endpoints require server authorization and are disabled in
pure mode.

## Lifecycle and Safety

- One ACP process/session per consultation, reused for intervention follow-ups.
- Streaming messages, reasoning, tool updates and plans feed the existing child
  session UI. Preview limits do not truncate the persisted event stream.
- The process is closed when the consultation finishes. Startup is limited to
  30 seconds; the existing per-turn timeout parameter applies to prompts.
- Cancellation sends `session/cancel`, then terminates the owned process group
  on POSIX (the direct child on Windows), escalating after a grace period.
- No automatic retry or cross-backend fallback: a failed request may already
  have performed operations. Change configuration explicitly before retrying.
- `permission: ask` routes each request
  through OpenCode's `external_agent_tool` permission rules and only grants
  `allow_once`. `permission: deny` refuses ACP permission requests.
- Consult calls default to `read-only`, including tools that previously bypassed approvals.
  Explicit `workspace-write` requires `external_consult_write` for the advisor and each root.
  Existing wildcard grants do not authorize these writes. Follow-ups retain the original mode.
  Headless providers may still refuse operations requiring their own approval.
- Read-only ACP Consult withholds configured MCP servers and the OpenCode bridge and denies
  permission requests other than read and search. Both modes reject reported targets
  outside the workspace. Commands, moves, unknown kinds and operations without locations
  also require `external_consult_operation` approval. Its pattern is `advisor:kind:cwd`.
  That approval folds in the `external_agent_tool` check (`requires`), so one operation
  raises one prompt while a deny on either permission still denies.
- Every consult execution (ACP or CLI) gets a server-minted `delegation` `{ id, advisor }`
  attached to all its permission requests: startup, writes, ACP tool calls and bridged
  OpenCode tools. Bridged calls prove membership with a per-run bridge token, so parallel
  delegations in one session stay separate. Clients use the id for per-run auto approval.
  These checks apply only to operations reported to the host. Native agent policy and the
  prompt can be the only constraints on unreported actions, even in read-only mode.
- The client advertises no host filesystem or terminal callbacks. This does
  **not** sandbox the adapter's own tools. Use a trusted adapter and its native
  read-only/sandbox controls; a read-only prompt is not a security boundary.
- Sessions are not automatically resumed after a process crash or app restart.
  Existing transcripts remain readable through OpenCode's session storage.

The `src/acp` module serves the opposite direction: OpenCode as an ACP agent for
external editors. It is not the client backend implemented here.

## Exposing OpenCode tools to ACP agents

`agent_backends.<advisor>.tools` lists OpenCode tool ids offered to that agent through an
`opencode-tools` stdio MCP server (`opencode agent-tools-bridge`, added to the ACP `mcpServers`
next to your configured servers). The default is empty: nothing is exposed. Only ids in
`tool-exposure.ts` (interaction, present, browser, task/query and consult tools) can be selected; shell and
edit tools never appear. Select them per agent in **Config > External Agents**.

- The bridge calls back into this sidecar (`/agent-backend/bridge/*`). Calls run with a real
  tool context, follow OpenCode permission rules, and are recorded as normal tool parts in the
  session, so `present_*` cards render. The agent's own echo of the call is hidden.
- The bridge receives the sidecar address, session id and (when set) the server basic-auth
  credentials through its environment. Treat the adapter as trusted.
- Consult tools are withheld inside a nested consultation (`OPENCODE_BRIDGE_DEPTH`).
- Changes apply to agent processes started afterwards.

To let an ACP agent ask a multiple-choice question, enable **User interaction → question**
for that agent (or add `"question"` to `agent_backends.<advisor>.tools`). In a new ACP
session OpenCode guides the agent to use the MCP `question` tool. The normal question
dock shows the choices and returns the answer to the agent in the same turn. This
requires an adapter that loads the `opencode-tools` MCP server; the agent's own
`ask_question` tool and numbered lists in chat are not converted to question requests.

### Question deadlines

The bridge records when `tools/call` arrives. The sidecar takes the earlier of the adapter's
tool deadline and any configured `agent_channels.timeout_ms` deadline for the current turn.
It reserves two seconds for the expiry sweep and transport, then honors a shorter question
timeout. A bounded question has `fixedDeadline: true` and ignores focus and pause requests.
Other questions retain the renewable focus lease. Stopping the turn still withdraws the question.
Later messages, including queued user input and background results, leave the pending request and its
deadline intact. The composer uses the request ID to track the question independently of message order.

Local ACP compatibility checks on 2026-12-16 used installed clients and a stdio wait tool.
Claude and Codex used a local model response fixture to trigger the real adapter call.

| Client | Observation | OpenCode behavior |
| --- | --- | --- |
| Antigravity 1.5.31 | Cancelled after 180 s in silent, 15 s progress and `_meta.timeoutSeconds=600` runs | Fixed, up to 178 s |
| Codex ACP 2.13.0 with Codex 0.174.0 | Cancelled after 300 s. A complete native server definition with a 420 s limit passed 330 s. | Fixed, up to 298 s for the injected server |
| DSH 0.2.2-rc.1 | Cancelled after 60 s. A separate native profile with `toolCallTimeoutMs=390000` passed 330 s. | Fixed, up to 58 s for the injected server |
| Claude ACP 0.114.0 | Passed 330 s. Explicit `MCP_TOOL_TIMEOUT=4000` cancelled at 4 s despite progress. | Honor explicit positive values in milliseconds |
| Kiro 3.10.3 | V2 passed 330 s. V3 required login. | Retain focus pause |
| Pi ACP 0.0.35 | Injected server unavailable. Native Pi MCP cancelled at 60 s and passed 75 s with progress. | No inferred ACP limit |
| Cline, Droid, Devin, Qoder | Authentication or network failure before `tools/call` | No inferred ACP limit |

The limits are measured defaults, not protocol guarantees. Recheck when upgrading adapters or using
custom launchers. OpenCode keeps the per-session bridge credentials in the injected server environment.
It does not copy them into native profiles or `CODEX_CONFIG`, which the adapter can log at startup.

## Verification

To measure the deadline of an installed ACP client, run the optional live probe from `packages/opencode`.
Each command starts a fresh session in a temporary directory and sends one model prompt, which can incur usage charges.

```sh
bun script/test-acp-mcp-timeout.ts 210 agy acp
PROBE_PROGRESS=1 bun script/test-acp-mcp-timeout.ts 210 agy acp
PROBE_META=1 bun script/test-acp-mcp-timeout.ts 210 agy acp
```

Replace `agy acp` with the adapter's launch command. Measure from `called`, excluding startup and inference.
Only a marker returned by the agent confirms delivery. A missing call, authentication failure or missing marker
alone cannot establish a timeout. Compare progress against the silent run only when the trace includes `progress`.
Passing a probe establishes a lower bound on the client's limit.

From `packages/opencode`:

```sh
bun test test/agent-backend test/pi test/tool/*consult*.test.ts test/session/external*.test.ts
bun run typecheck
```

`packages/desktop/scripts/agent-backend-e2e.ts` exercises all three backends
through an isolated bundled Electron sidecar and verifies persisted child
messages and backend logs without using paid models.

Run it with `--desktop --install-ui` to also verify real managed installation,
confirmation cancellation, authentication status, removal and the configuration
page's explicit message test. `script/test-agent-adapter-install.ts` downloads
the reviewed releases into a temporary store, checks their real ACP handshake
without model prompts, and removes them again.
