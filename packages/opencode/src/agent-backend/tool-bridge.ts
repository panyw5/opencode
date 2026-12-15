import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"
import { BRIDGE_ENV } from "./tool-bridge-env"
import { BRIDGE_SERVER_NAME } from "./tool-exposure"

type Target = {
  url: string
  advisor: string
  sessionID: string
  directory: string
  depth: number
  connection?: string
  authorization?: string
}

function target(env: NodeJS.ProcessEnv): Target {
  const url = env[BRIDGE_ENV.url]
  const advisor = env[BRIDGE_ENV.advisor]
  const sessionID = env[BRIDGE_ENV.session]
  const directory = env[BRIDGE_ENV.directory]
  if (!url || !advisor || !sessionID || !directory) throw new Error("opencode tool bridge is missing its environment")
  const password = env[BRIDGE_ENV.password]
  const username = env[BRIDGE_ENV.username] || "opencode"
  return {
    url: url.replace(/\/$/, ""),
    advisor,
    sessionID,
    directory,
    depth: Number(env[BRIDGE_ENV.depth] ?? 0) || 0,
    ...(env[BRIDGE_ENV.connection] ? { connection: env[BRIDGE_ENV.connection] } : {}),
    ...(password ? { authorization: `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}` } : {}),
  }
}

function log(message: string) {
  // stdout carries MCP frames; diagnostics go to stderr only.
  process.stderr.write(`[opencode-tools] ${message}\n`)
}

async function post<T>(to: Target, path: string, body: unknown, signal?: AbortSignal, waitForAnswer = false): Promise<T> {
  // The question service owns the deadline, including the renewable pause.
  // Bun's own fetch timeout is independent of the MCP cancellation signal.
  const transport = waitForAnswer && typeof Bun !== "undefined" ? { timeout: false } : {}
  const response = await fetch(`${to.url}${path}?directory=${encodeURIComponent(to.directory)}`, {
    ...transport,
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(to.authorization ? { authorization: to.authorization } : {}),
    },
    body: JSON.stringify(body),
    signal,
  })
  if (!response.ok)
    throw new Error(`OpenCode ${path} failed: HTTP ${response.status} ${(await response.text()).slice(0, 500)}`)
  return (await response.json()) as T
}

export async function serveToolBridge(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const to = target(env)
  log(`start advisor=${to.advisor} session=${to.sessionID} url=${to.url}`)
  const server = new Server({ name: BRIDGE_SERVER_NAME, version: "0.1.0" }, { capabilities: { tools: {} } })

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const tools = await post<Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>>(
      to,
      "/agent-backend/bridge/tools",
      { advisor: to.advisor, sessionID: to.sessionID, depth: to.depth },
    )
    log(`tools/list count=${tools.length}`)
    return {
      tools: tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: { type: "object" as const, ...tool.inputSchema },
      })),
    }
  })

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const started = Date.now()
    log(`tools/call start tool=${request.params.name}`)
    try {
      const result = await post<{
        isError: boolean
        text: string
        images: Array<{ mimeType: string; data: string }>
      }>(
        to,
        "/agent-backend/bridge/call",
        {
          advisor: to.advisor,
          sessionID: to.sessionID,
          depth: to.depth,
          ...(to.connection ? { connection: to.connection } : {}),
          ...(request.params.name === "question" ? { startedAt: started } : {}),
          name: request.params.name,
          arguments: request.params.arguments ?? {},
        },
        extra.signal,
        request.params.name === "question",
      )
      log(`tools/call done tool=${request.params.name} error=${result.isError} ms=${Date.now() - started}`)
      return {
        isError: result.isError,
        content: [
          { type: "text" as const, text: result.text },
          ...result.images.map((image) => ({ type: "image" as const, mimeType: image.mimeType, data: image.data })),
        ],
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      log(`tools/call failed tool=${request.params.name} ms=${Date.now() - started} cancelled=${extra.signal.aborted} error=${message}`)
      return { isError: true, content: [{ type: "text" as const, text: message }] }
    }
  })

  await server.connect(new StdioServerTransport())
  process.stdin.resume()
  await new Promise<void>((resolve) => {
    if (process.stdin.readableEnded) return resolve()
    process.stdin.once("end", () => resolve())
    process.stdin.once("close", () => resolve())
  })
  log("stdin closed, exiting")
}
