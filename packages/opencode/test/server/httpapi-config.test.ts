import { afterEach, describe, expect } from "bun:test"
import path from "path"
import { Server } from "../../src/server/server"
import { GlobalBus, type GlobalEvent } from "@/bus/global"
import { mkdir } from "fs/promises"
import * as Log from "@opencode-ai/core/util/log"
import { Global } from "@opencode-ai/core/global"
import { Effect, Fiber } from "effect"
import { parse } from "jsonc-parser"
import { resetDatabase } from "../fixture/db"
import { disposeAllInstances, tmpdir } from "../fixture/fixture"
import { it } from "../lib/effect"
import { waitGlobalBusEvent } from "./global-bus"

void Log.init({ print: false })

function app() {
  return Server.Default().app
}

function waitGlobalConfigUpdated(username: string) {
  return waitGlobalBusEvent({
    message: "timed out waiting for global config update",
    predicate: (event) =>
      event.payload.type === "global.config.updated" &&
      event.directory === "global" &&
      event.payload.properties?.username === username,
  })
}

const tmpdirEffect = (options: Parameters<typeof tmpdir>[0]) =>
  Effect.acquireRelease(
    Effect.promise(() => tmpdir(options)),
    (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
  )

const projectConfig = Effect.fnUntraced(function* (directory: string, route = "/config", init?: RequestInit) {
  const headers = new Headers(init?.headers)
  headers.set("x-opencode-directory", directory)
  const response = yield* Effect.promise(() => Promise.resolve(app().request(route, { ...init, headers })))
  expect(response.status).toBe(200)
  return yield* Effect.promise(() => response.json())
})

const patchConfig = (directory: string, patch: object) =>
  projectConfig(directory, "/config", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(patch),
  })

const disposalEvents = (directory: string) => {
  const events: GlobalEvent[] = []
  const listener = (event: GlobalEvent) => {
    if (event.directory === directory && event.payload.type === "server.instance.disposed") events.push(event)
  }
  return Effect.acquireRelease(
    Effect.sync(() => {
      GlobalBus.on("event", listener)
      return events
    }),
    () => Effect.sync(() => GlobalBus.off("event", listener)),
  )
}

afterEach(async () => {
  await disposeAllInstances()
  await resetDatabase()
})

describe("config HttpApi", () => {
  it.live(
    "patches the highest precedence local config without disposing the instance",
    Effect.gen(function* () {
      const tmp = yield* tmpdirEffect({ config: { username: "json-user", formatter: false, lsp: false } })
      const file = path.join(tmp.path, "opencode.jsonc")
      yield* Effect.promise(() =>
        Bun.write(
          file,
          `{ "$schema": "https://opencode.ai/config.json",
            // keep this comment
            "username": "jsonc-user",
            "permission": "allow",
            "instructions": ["{env:CONFIG_HOT_APPLY_TEST}"]
          }`,
        ),
      )
      const disposed = yield* disposalEvents(tmp.path)
      expect(yield* projectConfig(tmp.path)).toMatchObject({ username: "jsonc-user" })

      const result = yield* patchConfig(tmp.path, { username: "patched-user", permission: { bash: "deny" } })
      expect(result).toMatchObject({
        username: "patched-user",
        permission: { bash: "deny" },
        formatter: false,
        lsp: false,
      })
      expect(yield* projectConfig(tmp.path)).toEqual(result)

      const written = yield* Effect.promise(() => Bun.file(file).text())
      expect(written).toContain("// keep this comment")
      expect(written).toContain("{env:CONFIG_HOT_APPLY_TEST}")
      expect(parse(written).username).toBe("patched-user")
      expect(yield* Effect.promise(() => Bun.file(path.join(tmp.path, "opencode.json")).json())).toMatchObject({
        username: "json-user",
      })
      expect(disposed).toEqual([])
    }),
  )

  it.live(
    "creates a discoverable config in the requested subdirectory without modifying its ancestor or legacy file",
    Effect.gen(function* () {
      const tmp = yield* tmpdirEffect({ git: true, config: { username: "ancestor", formatter: false, lsp: false } })
      const directory = path.join(tmp.path, "subdir")
      yield* Effect.promise(() => mkdir(directory))
      const legacy = path.join(directory, "config.json")
      const before = JSON.stringify({ username: "legacy-user" })
      yield* Effect.promise(() => Bun.write(legacy, before))

      expect(yield* projectConfig(directory)).toMatchObject({ username: "ancestor" })
      const ancestor = path.join(tmp.path, "opencode.json")
      const ancestorText = yield* Effect.promise(() => Bun.file(ancestor).text())
      expect(yield* patchConfig(directory, { username: "subdir-user" })).toMatchObject({
        username: "subdir-user",
        formatter: false,
      })
      expect(yield* Effect.promise(() => Bun.file(legacy).text())).toBe(before)
      expect(yield* Effect.promise(() => Bun.file(ancestor).text())).toBe(ancestorText)
      const local = path.join(directory, "opencode.json")
      expect(yield* Effect.promise(() => Bun.file(local).json())).toMatchObject({ username: "subdir-user" })
      expect(yield* patchConfig(directory, { snapshot: false })).toMatchObject({ username: "subdir-user" })
      expect(yield* Effect.promise(() => Bun.file(local).json())).toMatchObject({
        username: "subdir-user",
        snapshot: false,
      })
    }),
  )

  it.live(
    "reloads only the requested directory after an on-disk edit, without disposing it",
    Effect.gen(function* () {
      const first = yield* tmpdirEffect({ config: { username: "first", formatter: false, lsp: false } })
      const second = yield* tmpdirEffect({ config: { username: "second", formatter: false, lsp: false } })
      const disposed = yield* disposalEvents(first.path)
      expect(yield* projectConfig(first.path)).toMatchObject({ username: "first" })
      expect(yield* projectConfig(second.path)).toMatchObject({ username: "second" })

      yield* Effect.promise(() =>
        Promise.all(
          [first, second].map(({ path: directory }) =>
            Bun.write(
              path.join(directory, "opencode.json"),
              JSON.stringify({ username: "disk-user", formatter: false, lsp: false }),
            ),
          ),
        ),
      )
      expect(yield* projectConfig(first.path)).toMatchObject({ username: "first" })
      const result = yield* projectConfig(first.path, "/config/reload", { method: "POST" })
      expect(result).toMatchObject({ username: "disk-user" })
      expect(yield* projectConfig(first.path)).toEqual(result)
      expect(yield* projectConfig(second.path)).toMatchObject({ username: "second" })
      expect(disposed).toEqual([])
    }),
  )

  it.live(
    "applies agent and command changes to an already loaded project",
    Effect.gen(function* () {
      const tmp = yield* tmpdirEffect({ config: { formatter: false, lsp: false } })
      const disposed = yield* disposalEvents(tmp.path)
      const agent = "config-refresh-fixture"
      const command = "config-refresh-command"
      expect(yield* projectConfig(tmp.path, "/agent")).not.toContainEqual(expect.objectContaining({ name: agent }))
      expect(yield* projectConfig(tmp.path, "/command")).not.toContainEqual(expect.objectContaining({ name: command }))

      yield* patchConfig(tmp.path, {
        agent: { [agent]: { description: "Current fixture agent", mode: "subagent" } },
        command: { [command]: { template: "Current fixture command" } },
      })

      expect(yield* projectConfig(tmp.path, "/agent")).toContainEqual(
        expect.objectContaining({ name: agent, description: "Current fixture agent" }),
      )
      expect(yield* projectConfig(tmp.path, "/command")).toContainEqual(
        expect.objectContaining({ name: command, template: "Current fixture command" }),
      )
      expect(disposed).toEqual([])
    }),
  )

  it.live(
    "serves global config update as an incremental global event",
    Effect.gen(function* () {
      const tmp = yield* tmpdirEffect({})
      const previousConfigPath = Global.Path.config
      ;(Global.Path as { config: string }).config = tmp.path
      const configUpdated = yield* waitGlobalConfigUpdated("patched-global-user").pipe(
        Effect.forkScoped({ startImmediately: true }),
      )

      try {
        const response = yield* Effect.promise(() =>
          Promise.resolve(
            app().request("/global/config", {
              method: "PATCH",
              headers: {
                "content-type": "application/json",
              },
              body: JSON.stringify({ username: "patched-global-user", formatter: false, lsp: false }),
            }),
          ),
        )

        expect(response.status).toBe(200)
        expect(yield* Effect.promise(() => response.json())).toMatchObject({
          username: "patched-global-user",
          formatter: false,
          lsp: false,
        })
        const event = yield* Fiber.join(configUpdated)
        expect(event.payload.properties).toMatchObject({
          username: "patched-global-user",
          formatter: false,
          lsp: false,
        })
        expect(yield* Effect.promise(() => Bun.file(path.join(tmp.path, "opencode.jsonc")).json())).toMatchObject({
          username: "patched-global-user",
          formatter: false,
          lsp: false,
        })
      } finally {
        ;(Global.Path as { config: string }).config = previousConfigPath
      }
    }),
  )

  it.live(
    "returns the merged global config after updating the primary file",
    Effect.gen(function* () {
      const tmp = yield* tmpdirEffect({})
      const previousConfigPath = Global.Path.config
      ;(Global.Path as { config: string }).config = tmp.path

      try {
        yield* Effect.promise(() =>
          Promise.all([
            Bun.write(
              path.join(tmp.path, "config.json"),
              JSON.stringify({ provider: { inherited: { name: "Inherited" } } }),
            ),
            Bun.write(
              path.join(tmp.path, "opencode.jsonc"),
              JSON.stringify({ $schema: "https://opencode.ai/config.json" }),
            ),
          ]),
        )

        const response = yield* Effect.promise(() =>
          Promise.resolve(
            app().request("/global/config", {
              method: "PATCH",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ username: "patched-user" }),
            }),
          ),
        )

        expect(response.status).toBe(200)
        expect(yield* Effect.promise(() => response.json())).toMatchObject({
          username: "patched-user",
          provider: { inherited: { name: "Inherited" } },
        })
      } finally {
        ;(Global.Path as { config: string }).config = previousConfigPath
      }
    }),
  )

  it.live(
    "removes a global provider through the config HttpApi",
    Effect.gen(function* () {
      const tmp = yield* tmpdirEffect({})
      const previousConfigPath = Global.Path.config
      ;(Global.Path as { config: string }).config = tmp.path

      try {
        yield* Effect.promise(() =>
          Bun.write(
            path.join(tmp.path, "config.json"),
            JSON.stringify({
              provider: {
                keep: { npm: "@ai-sdk/openai-compatible", models: { model: { name: "Model" } } },
                remove: { npm: "@ai-sdk/openai-compatible", models: { model: { name: "Model" } } },
              },
            }),
          ),
        )
        yield* Effect.promise(() => Bun.write(path.join(tmp.path, "opencode.jsonc"), "{}"))

        const response = yield* Effect.promise(() =>
          Promise.resolve(
            app().request("/global/config", {
              method: "PATCH",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ provider: { remove: {} } }),
            }),
          ),
        )

        expect(response.status).toBe(200)
        const refresh = yield* Effect.promise(() =>
          Promise.resolve(app().request("/global/config/refresh", { method: "POST" })),
        )
        expect(refresh.status).toBe(200)
        const refreshBody = yield* Effect.promise(() => refresh.text())
        expect(JSON.parse(refreshBody)).toMatchObject({
          provider: { keep: { npm: "@ai-sdk/openai-compatible" } },
        })
        const persistedPrimaryText = yield* Effect.promise(() => Bun.file(path.join(tmp.path, "opencode.jsonc")).text())
        const persistedLegacyText = yield* Effect.promise(() => Bun.file(path.join(tmp.path, "config.json")).text())
        const persistedPrimary = parse(persistedPrimaryText)
        const persistedLegacy = parse(persistedLegacyText)
        expect(persistedPrimary.provider?.remove).toBeUndefined()
        expect(persistedLegacy.provider?.remove).toBeUndefined()
      } finally {
        ;(Global.Path as { config: string }).config = previousConfigPath
      }
    }),
  )

  it.live(
    "refreshes cached global config from disk",
    Effect.gen(function* () {
      const tmp = yield* tmpdirEffect({})
      const previousConfigPath = Global.Path.config
      ;(Global.Path as { config: string }).config = tmp.path

      try {
        const first = yield* Effect.promise(() => Promise.resolve(app().request("/global/config")))
        expect(first.status).toBe(200)
        expect(yield* Effect.promise(() => first.json())).not.toMatchObject({
          username: "direct-file-user",
        })

        yield* Effect.promise(() =>
          Bun.write(path.join(tmp.path, "opencode.jsonc"), JSON.stringify({ username: "direct-file-user" })),
        )

        const refresh = yield* Effect.promise(() =>
          Promise.resolve(
            app().request("/global/config/refresh", {
              method: "POST",
            }),
          ),
        )
        expect(refresh.status).toBe(200)
        expect(yield* Effect.promise(() => refresh.json())).toMatchObject({
          username: "direct-file-user",
        })

        const second = yield* Effect.promise(() => Promise.resolve(app().request("/global/config")))
        expect(second.status).toBe(200)
        expect(yield* Effect.promise(() => second.json())).toMatchObject({
          username: "direct-file-user",
        })
      } finally {
        ;(Global.Path as { config: string }).config = previousConfigPath
      }
    }),
  )

  it.live(
    "refreshes global agent definitions in an already loaded project without disposing it",
    Effect.gen(function* () {
      const global = yield* tmpdirEffect({})
      const project = yield* tmpdirEffect({ config: { formatter: false, lsp: false } })
      const disposed = yield* disposalEvents(project.path)
      const previousConfigPath = Global.Path.config
      ;(Global.Path as { config: string }).config = global.path
      try {
        const agent = "global-refresh-fixture"
        const file = path.join(global.path, "opencode.jsonc")
        const refresh = () =>
          Effect.promise(() => Promise.resolve(app().request("/global/config/refresh", { method: "POST" })))
        yield* Effect.promise(() =>
          Bun.write(file, JSON.stringify({ agent: { [agent]: { description: "Before refresh", mode: "subagent" } } })),
        )
        expect((yield* refresh()).status).toBe(200)
        expect(yield* projectConfig(project.path, "/agent")).toContainEqual(
          expect.objectContaining({ name: agent, description: "Before refresh" }),
        )

        yield* Effect.promise(() =>
          Bun.write(file, JSON.stringify({ agent: { [agent]: { description: "After refresh", mode: "subagent" } } })),
        )
        expect((yield* refresh()).status).toBe(200)
        expect(yield* projectConfig(project.path, "/agent")).toContainEqual(
          expect.objectContaining({ name: agent, description: "After refresh" }),
        )
        expect(disposed).toEqual([])
      } finally {
        ;(Global.Path as { config: string }).config = previousConfigPath
      }
    }),
  )

  it.live(
    "removes a global provider config entry from disk",
    Effect.gen(function* () {
      const tmp = yield* tmpdirEffect({})
      const previousConfigPath = Global.Path.config
      ;(Global.Path as { config: string }).config = tmp.path
      const providerID = "delete-regression-provider"

      try {
        yield* Effect.promise(() =>
          Bun.write(
            path.join(tmp.path, "opencode.jsonc"),
            JSON.stringify({
              provider: {
                [providerID]: { npm: "@ai-sdk/openai-compatible", models: { test: { name: "Test" } } },
                keep: { npm: "@ai-sdk/openai-compatible", models: { test: { name: "Keep" } } },
              },
            }),
          ),
        )

        const response = yield* Effect.promise(() =>
          Promise.resolve(
            app().request(`/global/config/provider/${providerID}`, {
              method: "DELETE",
            }),
          ),
        )

        expect(response.status).toBe(200)
        const body = (yield* Effect.promise(() => response.json())) as { provider?: Record<string, unknown> }
        expect(body.provider?.[providerID]).toBeUndefined()
        expect(body.provider?.keep).toBeDefined()

        const written = yield* Effect.promise(() => Bun.file(path.join(tmp.path, "opencode.jsonc")).json())
        expect(written.provider?.[providerID]).toBeUndefined()
        expect(written.provider?.keep).toBeDefined()
      } finally {
        ;(Global.Path as { config: string }).config = previousConfigPath
      }
    }),
  )

  it.live(
    "refreshes provider list after manual global provider config changes",
    Effect.gen(function* () {
      const tmp = yield* tmpdirEffect({})
      const previousConfigPath = Global.Path.config
      ;(Global.Path as { config: string }).config = tmp.path

      try {
        const first = yield* Effect.promise(() =>
          Promise.resolve(
            app().request("/provider", {
              headers: {
                "x-opencode-directory": tmp.path,
              },
            }),
          ),
        )
        expect(first.status).toBe(200)
        const initial = (yield* Effect.promise(() => first.json())) as { all: Array<{ id: string }> }
        const providerID = initial.all[0]?.id
        expect(typeof providerID).toBe("string")
        if (!providerID) throw new Error("expected at least one provider")

        yield* Effect.promise(() =>
          Bun.write(path.join(tmp.path, "opencode.jsonc"), JSON.stringify({ disabled_providers: [providerID] })),
        )

        const refresh = yield* Effect.promise(() =>
          Promise.resolve(
            app().request("/global/config/refresh", {
              method: "POST",
            }),
          ),
        )
        expect(refresh.status).toBe(200)

        const second = yield* Effect.promise(() =>
          Promise.resolve(
            app().request("/provider", {
              headers: {
                "x-opencode-directory": tmp.path,
              },
            }),
          ),
        )
        expect(second.status).toBe(200)
        const refreshed = (yield* Effect.promise(() => second.json())) as {
          all: Array<{ id: string }>
          connected: string[]
        }
        expect(refreshed.all.some((provider) => provider.id === providerID)).toBe(true)
        expect(refreshed.connected.includes(providerID)).toBe(false)
      } finally {
        ;(Global.Path as { config: string }).config = previousConfigPath
      }
    }),
  )

  it.live(
    "serves config with active provider model status",
    Effect.gen(function* () {
      const tmp = yield* tmpdirEffect({
        config: {
          formatter: false,
          lsp: false,
          provider: {
            omniroute: {
              models: {
                "gpt-4o": {
                  status: "active",
                },
              },
            },
          },
        },
      })

      const response = yield* Effect.promise(() =>
        Promise.resolve(
          app().request("/config", {
            headers: {
              "x-opencode-directory": tmp.path,
            },
          }),
        ),
      )

      expect(response.status).toBe(200)
      expect(yield* Effect.promise(() => response.json())).toMatchObject({
        provider: {
          omniroute: {
            models: {
              "gpt-4o": {
                status: "active",
              },
            },
          },
        },
      })
    }),
  )
})
