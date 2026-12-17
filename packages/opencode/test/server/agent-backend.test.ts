import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { Server } from "@/server/server"
import { adapterCatalog } from "@/agent-backend/catalog"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.empty)
describe("ACP management API", () => {
  it.instance("inspects without installing, rejects unreviewed releases and reports authentication separately", () =>
    Effect.gen(function* () {
      const instance = yield* TestInstance
      const request = (route: string, body?: unknown) =>
        Effect.promise(async () => {
          const response = await Server.Default().app.request(route, {
            method: body === undefined ? "GET" : "POST",
            headers: { "x-opencode-directory": instance.directory, "content-type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body),
          })
          return { status: response.status, body: (await response.json()) as any }
        })
      const status = yield* request("/agent-backend")
      expect(status.status).toBe(200)
      expect(status.body.target).toBeTruthy()
      expect(status.body.adapters.map((item: { advisor: string }) => item.advisor)).toEqual(
        adapterCatalog.map((item) => item.advisor),
      )
      const prepared = yield* request("/agent-backend/prepare", {
        advisor: "codex",
        version: "2.5.0",
        action: "install",
      })
      expect(prepared.status).toBe(200)
      expect(prepared.body.integrity).toMatch(/^sha512-/)
      const unchanged = yield* request("/agent-backend")
      expect(unchanged.body.adapters).toEqual(status.body.adapters)
      expect(
        (yield* request("/agent-backend/prepare", { advisor: "codex", version: "next", action: "install" })).status,
      ).toBe(400)
      expect((yield* request("/agent-backend/commit", { token: "not-a-confirmation" })).status).toBe(400)
      const probe = yield* request("/agent-backend/probe", {
        advisor: "claude",
        config: {
          type: "acp",
          command: [process.execPath, `${import.meta.dir}/../fixture/acp-agent.mjs`],
          env: { ACP_FIXTURE_AUTH: "1" },
        },
      })
      expect(probe.status).toBe(200)
      expect(probe.body).toMatchObject({ status: "authentication_required", authMethods: [{ id: "fixture-login" }] })
      expect((yield* request("/agent-backend/probe", { advisor: "claude", config: { type: "cli-json" } })).status).toBe(
        400,
      )
      // Kiro follows the same ACP configuration requirement as every other channel.
      for (const advisor of ["kiro", "claude"])
        expect((yield* request("/agent-backend/agent-sessions", { advisor })).status).toBe(400)
    }),
  )
  it.instance("lists models for an unsaved ACP configuration without applying a stale selection", () =>
    Effect.gen(function* () {
      const instance = yield* TestInstance
      const options = yield* Effect.promise(async () => {
        const response = await Server.Default().app.request("/agent-backend/channel-options", {
          method: "POST",
          headers: { "x-opencode-directory": instance.directory, "content-type": "application/json" },
          body: JSON.stringify({
            advisor: "claude",
            config: {
              type: "acp",
              command: [process.execPath, `${import.meta.dir}/../fixture/acp-agent.mjs`],
              model: "stale-model",
              mode: "stale-mode",
            },
          }),
        })
        expect(response.status).toBe(200)
        return response.json()
      })
      expect(options).toMatchObject({
        model: "fixture/default",
        models: [
          { id: "fixture/default", name: "Default" },
          { id: "fixture/other", name: "Other" },
        ],
      })
    }),
  )

  it.instance("does not expose a local Kiro import endpoint in the API contract", () =>
    Effect.gen(function* () {
      const api = yield* Effect.promise(() => Server.openapi())
      expect(api.paths).not.toHaveProperty("/agent-backend/kiro/import")
      for (const route of ["/agent-backend/agent-sessions", "/agent-backend/session-preview"]) {
        const body = api.paths?.[route]?.post?.requestBody as {
          content: { "application/json": { schema: { properties: Record<string, unknown> } } }
        }
        expect(body.content["application/json"].schema.properties).not.toHaveProperty("local")
      }
    }),
  )
})
