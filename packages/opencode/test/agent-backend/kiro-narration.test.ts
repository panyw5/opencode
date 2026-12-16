import { describe, expect, test } from "bun:test"
import { appendFile, mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { AcpTranscript } from "../../src/agent-backend/acp-transcript"
import { KiroNarration } from "../../src/agent-backend/kiro-narration"
import { tmpdir } from "../fixture/fixture"

/** Minimal signature carrying the protobuf block-kind field the reader looks for. */
const signature = (kind: string) =>
  Buffer.concat([Buffer.from([0x08, 0x04, 0x12, 0x10, 0x0a, 0x00, 0x42, kind.length]), Buffer.from(kind)]).toString(
    "base64",
  )

const thought = (text: string) => ({
  sessionId: "kiro",
  update: { sessionUpdate: "agent_thought_chunk" as const, content: { type: "text" as const, text } },
})
const tool = (id: string) => ({
  sessionId: "kiro",
  update: { sessionUpdate: "tool_call" as const, toolCallId: id, title: id, status: "completed" as const },
})

const v3Line = (text: string, kind: string) =>
  JSON.stringify({
    payload: { type: "assistant", operationType: "Reasoning", content: text, reasoningSignature: signature(kind) },
  }) + "\n"

describe("Kiro narration", () => {
  test("reads the block kind from a reasoning signature", () => {
    expect(KiroNarration.signatureKind(signature("narration"))).toBe("narration")
    expect(KiroNarration.signatureKind(signature("thinking"))).toBe("thinking")
    expect(KiroNarration.signatureKind(undefined)).toBeUndefined()
  })

  test("relabels V3 narration thought chunks as messages and keeps thinking", async () => {
    await using tmp = await tmpdir()
    const dir = path.join(tmp.path, "sessions", "6dffb1454f8932f6", "sess_fixture")
    await mkdir(dir, { recursive: true })
    const file = path.join(dir, "messages.jsonl")
    await writeFile(file, v3Line("private plan\n\n", "thinking"))

    const live = new AcpTranscript()
    const captured: string[] = []
    live.onTranscript = (item) => captured.push(`${item.id}:${item.kind}`)
    live.beginTurn("go")
    live.apply(thought("private plan\n\n"))
    live.apply(tool("a"))
    live.apply(thought("这个问题已修好。\n\n"))
    live.apply(tool("b"))

    const reader = new KiroNarration.Reader("sess_fixture", tmp.path)
    expect(await reader.relabel(live, false)).toBe(1)

    // Kiro appends the block after it finished streaming, with a partial last line.
    const line = v3Line("这个问题已修好。\n\n", "narration")
    await appendFile(file, line.slice(0, 20))
    expect(await reader.relabel(live, false)).toBe(1)
    await appendFile(file, line.slice(20))
    expect(await reader.relabel(live, false)).toBe(0)

    expect(live.transcript.map((item) => item.kind)).toEqual(["reasoning", "tool", "message", "tool"])
    expect(captured.at(-1)).toBe("1:chunk:2:message")
  })

  test("reads V2 session files and closes a relabeled open chunk", async () => {
    await using tmp = await tmpdir()
    await mkdir(path.join(tmp.path, "sessions", "cli"), { recursive: true })
    await writeFile(
      path.join(tmp.path, "sessions", "cli", "uuid-fixture.jsonl"),
      JSON.stringify({
        version: "v1",
        kind: "AssistantMessage",
        data: { content: [{ kind: "reasoningContent", data: { text: "summary", signature: signature("narration") } }] },
      }) + "\n",
    )
    const live = new AcpTranscript()
    live.beginTurn("go")
    live.apply(thought("summary"))
    await new KiroNarration.Reader("uuid-fixture", tmp.path).settle(live, 1)
    live.apply(thought("more thinking"))
    expect(live.transcript.map((item) => [item.kind, item.text])).toEqual([
      ["message", "summary"],
      ["reasoning", "more thinking"],
    ])
  })
})
