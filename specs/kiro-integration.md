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

## Import a local transcript

In a new OpenCode session draft, choose **Import Kiro session**, select a session, preview it, and confirm **Import copy**. OpenCode copies the local history into an ordinary session in the current workspace. It does not start Kiro, require a Kiro login, or edit the source. Importing the same source again in the same workspace opens the existing copy; it does not sync later changes.

Import supports Kiro v3 local history under `~/.kiro/sessions`. It copies user and assistant text and supported tool history. Cloud sessions, legacy SQLite stores, attachments, and Kiro checkpoints are outside the scope of this importer. Large transcripts are bounded to the first 32 MiB of history, and individual records over 512 KiB are skipped.
