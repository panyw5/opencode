/**
 * OpenCode tools that can be exposed to external ACP agents through the
 * `opencode-tools` MCP bridge. Exposure is opt-in per advisor via
 * `agent_backends.<advisor>.tools`; only ids listed here can ever be exposed,
 * so shell/edit style tools (which every agent already has natively) never appear.
 */
export const TOOL_GROUPS = ["interaction", "present", "browser", "task", "consult"] as const
export type ToolGroup = (typeof TOOL_GROUPS)[number]

export const BRIDGE_SERVER_NAME = "opencode-tools"

const GROUPS: Record<ToolGroup, readonly string[]> = {
  interaction: ["question"],
  present: ["present_file", "present_diagram", "present_task", "generate_image"],
  browser: [
    "browser_navigate",
    "browser_read",
    "browser_click",
    "browser_type",
    "browser_screenshot",
    "browser_console",
    "browser_scroll",
    "browser_close",
  ],
  task: [
    "task_list",
    "task_transcript",
    "session_transcript",
    "issue_query",
    "project_task_list",
    "project_task_get",
    "scheduled_task_list",
    "scheduled_task_get",
    "scheduled_task_runs",
    "repo_overview",
  ],
  consult: [
    "codex_consult",
    "claude_consult",
    "grok_consult",
    "dsh_consult",
    "pi_consult",
    "cline_consult",
    "droid_consult",
    "qoder_consult",
    "antigravity_consult",
    "devin_consult",
    "kiro_consult",
    "vibe_consult",
    "codebuddy_consult",
    "copilot_consult",
    "gpt_pro_consult",
  ],
}

export const EXPOSABLE_TOOLS: ReadonlyArray<{ id: string; group: ToolGroup }> = TOOL_GROUPS.flatMap((group) =>
  GROUPS[group].map((id) => ({ id, group })),
)

const GROUP_BY_ID = new Map(EXPOSABLE_TOOLS.map((item) => [item.id, item.group] as const))

export function toolGroup(id: string): ToolGroup | undefined {
  return GROUP_BY_ID.get(id)
}

export function isExposable(id: string) {
  return GROUP_BY_ID.has(id)
}

/**
 * Tools a bridge call may actually use: the advisor's saved selection, limited
 * to known exposable ids. Consult tools are withheld inside a child session so
 * an external agent cannot start a recursive chain of consultations.
 */
export function allowedTools(input: { selected: readonly string[] | undefined; nested: boolean }) {
  return [...new Set(input.selected ?? [])].filter(
    (id) => isExposable(id) && !(input.nested && toolGroup(id) === "consult"),
  )
}

export * as ToolExposure from "./tool-exposure"
