import { expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { piTranscript } from "@/agent-backend/cli-identity"
import path from "node:path"
import { runCli } from "@/agent-backend/cli-runner"
import { tmpdir } from "../fixture/fixture"

const posix = process.platform === "win32" ? test.skip : test

test("Pi requires an exact session header in the original directory", async () => {
  await using dir = await tmpdir()
  const sessions = path.join(dir.path, "sessions", "test")
  await mkdir(sessions, { recursive: true })
  const id = crypto.randomUUID()
  const source = path.join(sessions, `time_${id}.jsonl`)
  await expect(piTranscript(dir.path, dir.path, id)).rejects.toThrow("missing")
  await writeFile(source, JSON.stringify({ type: "session", id: crypto.randomUUID(), cwd: dir.path }))
  await expect(piTranscript(dir.path, dir.path, id)).rejects.toThrow("missing")
  await writeFile(source, JSON.stringify({ type: "session", id, cwd: dir.path }))
  await expect(piTranscript(dir.path, sessions, id)).rejects.toThrow("missing")
  expect(await piTranscript(dir.path, dir.path, id)).toBe(source)
})

posix("never puts prompts or branch context in the argument vector", async () => {
  await using dir = await tmpdir()
  const input = await fixture(dir.path, `
    const text = await Bun.stdin.text()
    if (text !== 'context-check\\n\\nprivate-prompt' || process.argv.some(v => v.includes('private-prompt'))) process.exit(2)
    console.log(JSON.stringify({type:'thread.started', thread_id:crypto.randomUUID()}))
    console.log(JSON.stringify({type:'item.completed', item:{id:'reply', type:'agent_message',text:'ok'}}))
    console.log(JSON.stringify({type:'turn.completed'}))`)
  expect(await runCli({ ...input, prompt: "private-prompt", beforeSend: () => "context-check" })).toBe("ok")
})

async function fixture(directory: string, script: string) {
  const binary = path.join(directory, "fixture")
  await writeFile(binary, `#!/usr/bin/env bun\n${script}`, { mode: 0o700 })
  return {
    advisor: "codex" as const, binary, env: {}, cwd: directory, prompt: "test", timeout: 2500,
    signal: new AbortController().signal, bind: async () => {}, publish: async () => {},
  }
}

for (const advisor of ["grok", "droid"] as const) {
  posix(`${advisor} fork binds only a new identity after successful exit`, async () => {
    await using dir = await tmpdir()
    const parent = crypto.randomUUID()
    const child = crypto.randomUUID()
    const bound: string[] = []
    const input = await fixture(dir.path, `
      const text = await Bun.stdin.text()
      const args = process.argv.slice(2)
      if (${advisor === "grok"} ? !args.includes("--resume=${parent}") || !args.includes("--fork-session") : args[args.indexOf("--fork")+1] !== "${parent}") process.exit(2)
      const sessionId = text.includes("reuse") ? "${parent}" : "${child}"
      console.log(JSON.stringify(${advisor === "grok"} ? {type:"end",stopReason:"end_turn",sessionId,text:"ok"} : {type:"completion",session_id:sessionId,finalText:"ok",turnAssistantMessageCount:1}))
      if (text.includes("fail")) process.exit(1)`)
    const run = (prompt: string) => runCli({ ...input, advisor, prompt, forkFrom: parent, bind: async id => { bound.push(id) } })
    await expect(run("reuse")).rejects.toThrow("reused")
    await expect(run("fail")).rejects.toThrow("failed")
    expect(bound).toEqual([])
    expect(await run("send")).toBe("ok")
    expect(bound).toEqual([child])
  })
}

posix("Claude asks the host for individual approvals and never puts the prompt in argv", async () => {
  await using dir = await tmpdir()
  const input = await fixture(dir.path, `
    const id = crypto.randomUUID()
    if (!process.argv.includes("--permission-prompt-tool") || process.argv.includes("private")) process.exit(1)
    const send = event => console.log(JSON.stringify(event))
    let index = 0
    for await (const line of console) {
      const event = JSON.parse(line)
      if (index === 0) {
        if (event.message.content !== "private") process.exit(2)
        send({type:"system",session_id:id})
      } else {
        if (event.response.request_id !== String(index) || event.response.response.behavior !== (index === 1 ? "allow" : "deny")) process.exit(3)
        if (index === 2) { send({type:"result",subtype:"success",session_id:id,result:"ok"}); break }
      }
      send({type:"control_request",request_id:String(++index),request:{subtype:"can_use_tool",tool_name:"Write",input:{file_path:"file"+index}}})
    }`)
  const seen: unknown[] = []
  expect(await runCli({ ...input, advisor:"claude", prompt:"private", mode:"ask", approve: async (name, args) => {
    seen.push([name, args.file_path])
    return seen.length === 1
  }})).toBe("ok")
  expect(seen).toEqual([["Write","file1"],["Write","file2"]])
})

posix("cancels an active CLI and never treats partial output as success", async () => {
  await using dir = await tmpdir()
  const abort = new AbortController()
  const input = await fixture(dir.path, `
    console.log(JSON.stringify({type:"thread.started",thread_id:crypto.randomUUID()}))
    console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",id:"a",text:"partial"}}))
    setInterval(()=>{}, 1000)`)
  await expect(runCli({ ...input, signal: abort.signal, publish: async () => abort.abort() })).rejects.toThrow("cancelled")
})

posix("a descendant holding stdout cannot keep a finished CLI alive", async () => {
  await using dir = await tmpdir()
  const input = await fixture(dir.path, `
    const p = Bun.spawn([process.execPath,"-e","setTimeout(()=>{}, 7000)"], {stdout:"inherit"})
    p.unref()
    process.exit(0)`)
  await expect(runCli(input)).rejects.toThrow(/failed|timed out/)
}, 5000)

posix("rejects mismatched session before streaming and validates timeout before spawning", async () => {
  await using dir = await tmpdir()
  const input = await fixture(dir.path, `console.log(JSON.stringify({type:"thread.started",thread_id:crypto.randomUUID()}))`)
  await expect(runCli({ ...input, timeout: -2 })).rejects.toThrow("Invalid CLI timeout")
  await expect(runCli({ ...input, sessionID: crypto.randomUUID() })).rejects.toThrow("Unexpected CLI session")
})
