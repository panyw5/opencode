# Kiro in OpenCode

Install [Kiro CLI](https://kiro.dev/docs/cli/setup/) on the machine running the OpenCode backend. Log in there with `kiro-cli login`. For a remote OpenCode connection, both the executable and the session store are on the remote host.

## CLI and ACP

- **CLI:** `@kiro` or the `kiro_consult` tool starts a headless Kiro consultation. The CLI runs without automatic approval of all tools. Kiro's own tool permissions apply.
- **ACP:** In **Configuration → External Agents → Kiro**, choose ACP and use the `kiro-cli acp` command. ACP can drive a new session or execute `@kiro` consultations. The existing ACP session picker can attach original Kiro sessions when the agent advertises both listing and loading.

The equivalent OpenCode configuration for ACP is:

```json
{
  "agent_backends": {
    "kiro": { "type": "acp", "command": ["kiro-cli", "acp"], "permission": "ask" }
  }
}
```

Use `{ "type": "cli-json" }` for the headless CLI backend. If the executable is not on the backend's `PATH`, configure its absolute path.

## Existing sessions

Select the Kiro channel in a new session draft and choose **Import session**. Like other ACP channels, this requires the agent to advertise session listing and loading. The imported session remains bound to Kiro and resumes through ACP; OpenCode does not read or copy Kiro's local session store.
