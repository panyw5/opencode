import { once } from "node:events"
import { createServer, type ServerResponse } from "node:http"
import type { PermissionRequest } from "@opencode-ai/sdk/v2/client"
import { expect, test as base } from "../fixtures"
import { mockOpenCodeServer } from "../utils/mock-server"
import { serverPort, sessionPath } from "../utils"

const directory = "/tmp/opencode-e2e-permission-recovery"
const project = {
  id: "permission-recovery",
  worktree: directory,
  name: "Permission recovery",
  time: { created: 1, updated: 1 },
}
const session = {
  id: "ses_permission_recovery",
  projectID: project.id,
  directory,
  title: "Permission recovery",
  version: "test",
  time: { created: 1, updated: 1 },
}

type Reply = "once" | "always" | "reject"
type Attempt = { id: string; sessionID: string; reply: Reply; status: number }

export function permissionRequest(id: string, permission: string): PermissionRequest {
  return {
    id,
    sessionID: session.id,
    permission,
    patterns: [`${directory}/${id}`],
    always: ["*"],
    metadata: {},
  }
}

export const test = base.extend<{
  permissionMock: {
    request: (request: PermissionRequest, options?: { asked?: boolean; failOnce?: boolean }) => void
    continueWith: (id: string, next: PermissionRequest) => void
    disconnect: () => void
    connections: () => number
    attempts: Attempt[]
    snapshots: string[][]
  }
}>({
  permissionMock: async ({ page }, use) => {
    const pending = new Map<string, PermissionRequest>()
    const nextRequests = new Map<string, PermissionRequest>()
    const failOnce = new Set<string>()
    const attempts: Attempt[] = []
    const snapshots: string[][] = []

    // The shared mock's SSE response ends immediately. Keep the connection open so
    // these tests can omit selected events without forcing an SSE reconnect.
    const streams = new Set<ServerResponse>()
    let connections = 0
    const server = createServer((_request, response) => {
      connections++
      response.writeHead(200, {
        "access-control-allow-origin": "*",
        "cache-control": "no-cache",
        "content-type": "text/event-stream",
      })
      response.write(`data: ${JSON.stringify({ payload: { type: "server.connected", properties: {} } })}\n\n`)
      streams.add(response)
      response.on("close", () => streams.delete(response))
    })
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    const address = server.address()
    if (!address || typeof address === "string") throw new Error("Missing mock SSE address")

    const backend = (url: URL) => url.port === serverPort
    try {
      await mockOpenCodeServer(page, {
        directory,
        project,
        sessions: [session],
        provider: { all: [], default: {}, connected: [] },
        pageMessages: () => ({ items: [] }),
      })
      await page.route(
        (url) => backend(url) && url.pathname === "/global/event",
        (route) => route.continue({ url: `http://127.0.0.1:${address.port}/global/event` }),
      )
      await page.route(
        (url) => backend(url) && url.pathname === "/global/health",
        (route) => route.fulfill({ json: { healthy: true, version: "test" } }),
      )
      await page.route(
        (url) => backend(url) && url.pathname === "/config",
        (route) => route.fulfill({ json: { permission: "ask" } }),
      )
      await page.route(
        (url) => backend(url) && url.pathname === "/permission",
        (route) => {
          snapshots.push([...pending.keys()])
          return route.fulfill({ json: [...pending.values()] })
        },
      )
      await page.route(
        (url) => backend(url) && /^\/session\/[^/]+\/permissions\/[^/]+$/.test(url.pathname),
        (route) => {
          const [, , sessionID, , id] = new URL(route.request().url()).pathname.split("/")
          const { response: reply } = route.request().postDataJSON() as { response: Reply }
          const status = sessionID !== session.id || !pending.has(id) ? 404 : failOnce.delete(id) ? 500 : 200
          attempts.push({ id, sessionID, reply, status })
          if (status !== 200) return route.fulfill({ status, json: { message: "Mock permission reply failed" } })
          pending.delete(id)
          const next = nextRequests.get(id)
          if (next) pending.set(next.id, next)
          return route.fulfill({ json: true })
        },
      )
      await page.addInitScript((directory) => {
        localStorage.setItem(
          "opencode.global.dat:server",
          JSON.stringify({
            projects: { local: [{ worktree: directory, expanded: true }] },
            lastProject: { local: directory },
          }),
        )
      }, directory)
      await page.goto(sessionPath(directory, session.id))
      await expect.poll(() => streams.size, { message: "mock SSE connection is open" }).toBe(1)
      await use({
        request(request, options) {
          pending.set(request.id, request)
          if (options?.failOnce) failOnce.add(request.id)
          if (!options?.asked) return
          const data = JSON.stringify({ directory, payload: { type: "permission.asked", properties: request } })
          for (const stream of streams) stream.write(`data: ${data}\n\n`)
        },
        continueWith: (id, next) => nextRequests.set(id, next),
        disconnect: () => { for (const stream of streams) stream.end() },
        connections: () => connections,
        attempts,
        snapshots,
      })
    } finally {
      for (const stream of streams) stream.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  },
})
