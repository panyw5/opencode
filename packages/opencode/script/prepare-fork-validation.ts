import { chmod, copyFile, mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { parse } from "jsonc-parser"

const root = process.argv[2]
const home = process.argv[3]
if (!root || !home || !root.startsWith("/private/tmp/"))
  throw new Error("Pass isolated /private/tmp root and source home")
const config = parse(await Bun.file(path.join(home, ".config/opencode/opencode.jsonc")).text())
const claude = await Bun.file(path.join(home, ".claude/settings.json")).json()
const model = config.small_model as string
const provider = model.slice(0, model.indexOf("/"))
for (const dir of ["home", "project", "config/opencode", "data", "cache", "state", "codex", "claude"]) {
  await mkdir(path.join(root, dir), { recursive: true })
}
await copyFile(path.join(home, ".codex/auth.json"), path.join(root, "codex/auth.json"))
await chmod(path.join(root, "codex/auth.json"), 0o600)
const output = {
  model,
  small_model: model,
  provider: { [provider]: config.provider[provider] },
  plugin: [],
  formatter: false,
  lsp: false,
  permission: { "*": "deny" },
  agent_backends: Object.fromEntries(
    ["codex", "pi", "claude"].map((advisor) => [
      advisor,
      {
        type: "acp",
        command: config.agent_backends[advisor].command,
        env: {
          ...(advisor === "claude" ? claude.env : {}),
          HOME: path.join(root, "home"),
          CODEX_HOME: path.join(root, "codex"),
          CLAUDE_CONFIG_DIR: path.join(root, "claude"),
        },
      },
    ]),
  ),
}
const target = path.join(root, "config/opencode/opencode.json")
await writeFile(target, JSON.stringify(output), { mode: 0o600 })
console.log(`Prepared isolated config at ${target}; credentials and adapter environment are not printed`)
