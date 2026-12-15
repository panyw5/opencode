#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

const args = process.argv.slice(2)
const has = (name) => existsSync(join(process.env.DSH_HOME, name))
if (args.includes("--help")) {
  if (has("help-timeout")) {
    process.on("SIGTERM", () => {})
    setInterval(() => {}, 1000)
    await new Promise(() => {})
  }
  const help = ["Usage: dsh headless [task]", "Options:"]
  if (!has("text-only")) help.push("  --json", "  --session-id <id>")
  if (has("legacy")) help.push("Example: dsh --profile headless --permission-mode read-only 'task'")
  else help.push("  --permission-mode <preset>", "  --approval-policy <policy>", "  --add-dir <path>")
  console.log(help.join("\n"))
  if (has("help-error")) {
    console.error("profile failed to initialize")
    process.exit(17)
  }
  process.exit(0)
}
const patches = args.flatMap((arg, index) => (arg === "--patch" ? [readFileSync(args[index + 1], "utf8")] : []))
appendFileSync(join(process.env.DSH_HOME, "calls.jsonl"), JSON.stringify({ args, cwd: process.cwd(), patches }) + "\n")
if (has("text-only")) {
  console.log("Initial fixture answer")
  process.exit(0)
}
const emit = (event) => console.log(JSON.stringify(event))
emit({ type: "session", sessionId: "session-dsh-fixture" })
emit({ type: "status", phase: "turn_end", reason: { kind: "completed" } })
emit({ type: "final", text: args.includes("--session-id") ? "Follow-up fixture answer" : "Initial fixture answer" })
