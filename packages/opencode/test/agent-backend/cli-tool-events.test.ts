import { expect, test } from "bun:test"
import { cliAdvisors, cliModes } from "@opencode-ai/util/cli-capabilities"
import { cliCommand } from "@/agent-backend/cli-protocol"
import { createCliToolEvents } from "@/agent-backend/cli-tool-events"

test("each advertised mode has a distinct command, with legacy restrictions by default", () => {
  for (const advisor of cliAdvisors) {
    const command = (mode?: string) => cliCommand({ advisor, mode, cwd: process.cwd(), prompt: "secret-fixture", stdin: true })
    expect(command()).toEqual(command("restricted"))
    const modes = cliModes(advisor)
    expect(new Set(modes.map(mode => JSON.stringify(command(mode)))).size).toBe(modes.length)
    for (const mode of modes) expect(command(mode).join(" ")).not.toContain("secret-fixture")
    expect(() => command("unknown")).toThrow("permission mode")
    if (advisor !== "claude") expect(() => command("ask")).toThrow()
    if (advisor === "droid" || advisor === "pi" || advisor === "grok" || advisor === "kiro") expect(() => command("workspace-write")).toThrow()
  }
})

test("native events update the same observed tool and exclude hidden content", () => {
  const samples = {
    codex: [{ type: "item.started", item: { id: "1", type: "command_execution", command: "pwd" } },
      { type: "item.completed", item: { id: "1", type: "command_execution", aggregated_output: "done", exit_code: 0 } }],
    claude: [{ type: "assistant", message: { content: [{ type: "tool_use", id: "1", name: "Write", input: {file_path:"test",content:"private"} }] } },
      { type: "user", message: { content: [{type:"tool_result",tool_use_id:"1",content:"done"}] } }],
    pi: [{type:"tool_execution_start",toolCallId:"1",toolName:"bash",args:{command:"pwd"}},
      {type:"tool_execution_end",toolCallId:"1",result:{content:[{type:"text",text:"done"}]}}],
    grok: [{type:"tool_call",toolCallId:"1",toolName:"read_file"},
      {type:"tool_call_update",toolCallId:"1",status:"completed",content:[{content:{text:"done"}}]}],
    dsh: [{type:"tool_call",callId:"1",tool:"read"},{type:"tool_result",callId:"1",result:"done"}],
    droid: [{type:"tool_call",toolUse:{id:"1",name:"Read"}},{type:"tool_result",toolUseId:"1",text:"done"}],
    kiro: [{type:"sessionUpdate",data:{update:{sessionUpdate:"tool_call",toolCallId:"1",title:"Read"}}},
      {type:"sessionUpdate",data:{update:{sessionUpdate:"tool_call_update",toolCallId:"1",status:"completed",content:[{type:"content",content:{type:"text",text:"done"}}]}}}],
  }
  for (const advisor of cliAdvisors) {
    const events = createCliToolEvents(advisor)
    events.push({ type: "thinking", text: "private" })
    const [start, end] = samples[advisor]
    events.push(start)
    expect(events.snapshot()[0].status).toBe("running")
    events.push(end)
    events.push(start)
    expect(events.snapshot()).toHaveLength(1)
    expect(events.snapshot()[0]).toMatchObject({status:"completed",text:"done"})
    expect(JSON.stringify(events.snapshot())).not.toContain("private")
  }
})

test("failed command output is bounded and credentials are redacted", () => {
  const events = createCliToolEvents("codex")
  events.push({type:"item.completed",item:{type:"command_execution",id:"1",command:"token=secret",exit_code:1,aggregated_output:"PASSWORD=secret " + "x".repeat(20000)}})
  expect(events.snapshot()[0].status).toBe("error")
  expect(JSON.stringify(events.snapshot())).not.toContain("secret")
  expect(events.snapshot()[0].text!.length).toBeLessThan(16500)
})
