// Ordered from preferred to legacy. Only these reviewed commands are used for
// discovery; a recommendation request cannot supply executable names or flags.
const commands: Partial<Record<string, readonly (readonly [string, ...string[]])[]>> = {
  grok: [["grok", "agent", "stdio"]],
  dsh: [["dsh", "acp"]],
  cline: [["cline", "--acp"]],
  droid: [["droid", "exec", "--output-format", "acp-daemon"], ["droid", "exec", "--output-format", "acp"]],
  qoder: [["qodercli", "--acp"]],
  antigravity: [["agy", "acp"], ["antigravity", "acp"]],
  devin: [["devin", "acp"]],
  kiro: [["kiro-cli", "acp", "--agent-engine", "v3"], ["kiro-cli", "acp"]],
  vibe: [["vibe-acp"]],
  codebuddy: [["codebuddy", "--acp"]],
  copilot: [["copilot", "--acp"]],
}

export function acpCommands(advisor: string) {
  return Object.hasOwn(commands, advisor) ? (commands[advisor] ?? []) : []
}
