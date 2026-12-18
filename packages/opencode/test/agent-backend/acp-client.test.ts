import { describe, expect, test } from "bun:test"
import { AcpAgentClient, AcpSessionBusy } from "../../src/agent-backend/acp-client"
import { AcpTranscript } from "../../src/agent-backend/acp-transcript"
import type { AcpConfig } from "../../src/agent-backend/schema"

const command = [process.execPath, `${import.meta.dir}/../fixture/acp-agent.mjs`]
const signal = () => AbortSignal.timeout(5000)
const make = (config: Partial<AcpConfig> = {}) => {
  const live = new AcpTranscript()
  const client = new AcpAgentClient({
    config: { type: "acp", command, ...config },
    cwd: import.meta.dir,
    onEvent: (event) => live.apply(event),
    requestPermission: async () => ({ outcome: { outcome: "selected", optionId: "reject" } }),
  })
  return { live, client }
}

describe("ACP subprocess backend", () => {
  test("recognizes structured Codex active-writer refusal before any prompt", async () => {
    const { client } = make({ env: { ACP_FIXTURE_LOAD_SESSION: "1", ACP_FIXTURE_BUSY: "structured" } })
    try {
      const error = await client
        .start(signal(), { resumeSessionID: "existing-thread", strictResume: true })
        .catch((error) => error)
      expect(error).toBeInstanceOf(AcpSessionBusy)
      expect(error).toMatchObject({ sessionID: "existing-thread", reasonCode: "thread_active_writer" })
      expect(client.sessionID).toBeUndefined()
    } finally {
      await client.stop()
    }
  })
  test("supports grouped session config options without legacy model methods", async () => {
    const { client } = make({ model: "fixture/other", env: { ACP_FIXTURE_CONFIG_OPTIONS: "1" } })
    try {
      await client.start(signal())
      expect(client.model).toBe("fixture/other")
    } finally {
      await client.stop()
    }
  })
  test("waits for late model options before selecting the requested model", async () => {
    const { client, live } = make({ model: "fixture/other", env: { ACP_FIXTURE_CONFIG_OPTIONS: "late" } })
    try {
      await client.start(signal())
      expect(client.model).toBe("fixture/other")
      live.beginTurn("model")
      await client.prompt("model", signal())
      expect(live.text).toContain("MODEL=fixture/other")
    } finally {
      await client.stop()
    }
  })
  test("defers the requested model until options arrive after the startup wait", async () => {
    const { client, live } = make({ model: "fixture/other", env: { ACP_FIXTURE_CONFIG_OPTIONS: "slow" } })
    try {
      await client.start(signal())
      expect(client.configOptions ?? []).toEqual([])
      live.beginTurn("model")
      await client.prompt("model", signal())
      expect(live.text).toContain("MODEL=fixture/other")
    } finally {
      await client.stop()
    }
  })
  test("fails the prompt when a deferred model is never advertised", async () => {
    const { client } = make({ model: "fixture/other", env: { ACP_FIXTURE_CONFIG_OPTIONS: "never" } })
    try {
      await client.start(signal())
      await expect(client.prompt("hello", AbortSignal.timeout(10000))).rejects.toThrow("requested model fixture/other")
    } finally {
      await client.stop()
    }
  }, 15000)
  test("negotiates capabilities, selects model/mode, streams tools and reuses the session", async () => {
    const { client, live } = make({ model: "fixture/other", mode: "code" })
    try {
      await client.start(signal())
      expect(client.model).toBe("fixture/other")
      expect(client.capabilities).toMatchObject({ loadSession: false })
      const session = client.sessionID
      live.beginTurn("first")
      await client.prompt("first", signal(), 1000)
      expect(live.text).toBe("ACP_REPLY_1: complete")
      expect(live.transcript.map((item) => item.kind)).toEqual(["reasoning", "message", "tool", "message"])
      expect(live.transcript.find((item) => item.kind === "tool")).toMatchObject({
        title: "Read fixture",
        status: "completed",
        text: "fixture contents",
      })
      live.beginTurn("unicode")
      await client.prompt("unicode", signal(), 1000)
      expect(client.sessionID).toBe(session)
      expect(live.text).toBe("ACP_REPLY_2: \u4f60\u597d\u2028\u4e16\u754c")
      expect(live.transcript.filter((item) => item.kind === "user")).toMatchObject([{ text: "unicode" }])
      expect(new Set(live.transcript.map((item) => item.id)).size).toBe(live.transcript.length)
    } finally {
      await client.stop()
    }
  })

  test("supports bidirectional permission responses", async () => {
    const { client, live } = make()
    try {
      await client.start(signal())
      live.beginTurn("permission")
      await client.prompt("permission", signal(), 1000)
      expect(live.text).toBe("PERMISSION_reject")
    } finally {
      await client.stop()
    }
  })

  test("rejects missing executables, unsupported protocol and unadvertised model/mode", async () => {
    for (const [config, message] of [
      [{ command: ["/nonexistent/acp-fixture"] }, "startup failed"],
      [{ env: { ACP_FIXTURE_VERSION: "999" } }, "protocol version"],
      [{ model: "missing" }, "requested model"],
      [{ mode: "missing" }, "requested mode"],
    ] as const) {
      const { client } = make(config)
      try {
        await expect(client.start(signal())).rejects.toThrow(message)
      } finally {
        await client.stop()
      }
    }
  })

  for (const [prompt, message] of [
    ["bad", "Invalid ACP output"],
    ["hang", "timed out"],
    ["exit", /closed|exited/],
  ]) {
    test(`reports ${prompt} without silently replaying the request`, async () => {
      const { client, live } = make()
      try {
        await client.start(signal())
        live.beginTurn(prompt!)
        await expect(client.prompt(prompt!, signal(), 100)).rejects.toThrow(message!)
      } finally {
        await client.stop()
      }
    })
  }

  test("returns non-end turn stop reasons to the caller", async () => {
    const { client, live } = make()
    try {
      await client.start(signal())
      live.beginTurn("limit")
      const response = await client.prompt("limit", signal(), 1000)
      expect(response.stopReason).toBe("max_tokens")
    } finally {
      await client.stop()
    }
  })

  test("renews the idle deadline on thoughts, messages and tool updates, then times out a silent turn", async () => {
    const { client, live } = make()
    try {
      await client.start(signal())
      live.beginTurn("slow-progress")
      // The fixture runs beyond the deadline, with progress at 180ms intervals.
      expect((await client.prompt("slow-progress", signal(), 350, "idle")).stopReason).toBe("end_turn")
      expect(live.text).toBe("Working")
      await expect(client.prompt("hang", signal(), 350, "idle")).rejects.toThrow("350ms without activity")
    } finally {
      await client.stop()
    }
  })

  for (const [prompt, kind, error] of [
    ["slow-progress", "fixed", "timed out after 350ms"],
    ["slow-foreign", "idle", "350ms without activity"],
    ["slow-metadata", "idle", "350ms without activity"],
  ] as const) {
    test(`${prompt} does not renew the ${kind} deadline`, async () => {
      const { client } = make()
      try {
        await client.start(signal())
        await expect(client.prompt(prompt, signal(), 350, kind)).rejects.toThrow(error)
      } finally {
        await client.stop()
      }
    })
  }

  test("cancels in-flight work and shuts down idempotently", async () => {
    const abort = new AbortController()
    const client = new AcpAgentClient({
      config: { type: "acp", command },
      cwd: import.meta.dir,
      onEvent: () => abort.abort(),
      requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
    })
    try {
      await client.start(signal())
      await expect(client.prompt("hang", abort.signal, 1000)).rejects.toThrow("aborted")
    } finally {
      await Promise.all([client.stop(), client.stop()])
    }
  })
  test("cancellation releases pending permission requests", async () => {
    const abort = new AbortController()
    let cancelled = false
    const client = new AcpAgentClient({
      config: { type: "acp", command },
      cwd: import.meta.dir,
      onEvent: () => {},
      requestPermission: async (_request, signal) => {
        const pending = new Promise<{ outcome: { outcome: "cancelled" } }>((resolve) => {
          signal.addEventListener(
            "abort",
            () => {
              cancelled = true
              resolve({ outcome: { outcome: "cancelled" } })
            },
            { once: true },
          )
        })
        abort.abort()
        return pending
      },
    })
    try {
      await client.start(signal())
      await expect(client.prompt("permission", abort.signal, 1000)).rejects.toThrow("aborted")
      expect(cancelled).toBe(true)
    } finally {
      await client.stop()
    }
  })

  test("runs prompt without a wall-clock timeout when timeout is omitted", async () => {
    const { client, live } = make()
    try {
      await client.start(signal())
      live.beginTurn("hello")
      const response = await client.prompt("hello", signal())
      expect(response.stopReason).toBe("end_turn")
      expect(live.text).toBe("ACP_REPLY_1: complete")

      const abort = new AbortController()
      const pending = client.prompt("hang", abort.signal)
      await Bun.sleep(50)
      abort.abort()
      await expect(pending).rejects.toThrow("aborted")
    } finally {
      await client.stop()
    }
  })
})
