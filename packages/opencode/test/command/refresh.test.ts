import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Agent } from "@/agent/agent"
import { Auth } from "@/auth"
import { Command } from "@/command"
import { Config } from "@/config/config"
import { registerDisposer } from "@/effect/instance-registry"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { MCP } from "@/mcp"
import { Plugin } from "@/plugin"
import { Provider } from "@/provider/provider"
import { Skill } from "@/skill"
import { provideInstance, provideTmpdirInstance } from "../fixture/fixture"
import { it } from "../lib/effect"

const layer = Layer.mergeAll(Agent.layer, Command.layer).pipe(
  Layer.provide(Layer.mock(Auth.Service, {})),
  Layer.provide(Layer.mock(Plugin.Service, {})),
  Layer.provide(Layer.mock(Provider.Service, {})),
  Layer.provide(Layer.mock(MCP.Service, { prompts: () => Effect.succeed({}) })),
  Layer.provide(Layer.mock(Skill.Service, { all: () => Effect.succeed([]), dirs: () => Effect.succeed([]) })),
  Layer.provide(RuntimeFlags.layer({})),
)

it.live("refreshes only the selected category and directory without disposing either instance", () => {
  let prompt = "before"
  // Model an updated upstream config snapshot independently of Config's reload implementation.
  const config = Layer.mock(Config.Service, {
    get: () =>
      Effect.sync(() => ({
        default_agent: "custom",
        agent: { custom: { prompt } },
        command: { custom: { template: prompt } },
      })),
  })

  return provideTmpdirInstance((b) =>
    Effect.gen(function* () {
      const agents = yield* Agent.Service
      const commands = yield* Command.Service
      const read = Effect.gen(function* () {
        return {
          agent: (yield* agents.get("custom")).prompt,
          command: (yield* commands.get("custom"))?.template,
        }
      })

      // A is the active instance in the inner fixture; B uses the same services.
      yield* provideTmpdirInstance(() =>
        Effect.gen(function* () {
          const readB = read.pipe(provideInstance(b))
          const before = { agent: "before", command: "before" }
          expect(yield* read).toEqual(before)
          expect(yield* readB).toEqual(before)

          const disposed: string[] = []
          yield* Effect.acquireRelease(
            Effect.sync(() =>
              registerDisposer(async (key) => {
                disposed.push(key)
              }),
            ),
            (off) => Effect.sync(off),
          )

          prompt = "after"
          expect(yield* read).toEqual(before)

          yield* agents.invalidateDirectory()
          expect(yield* read).toEqual({ agent: "after", command: "before" })
          expect((yield* agents.defaultInfo()).prompt).toBe("after")
          expect(yield* readB).toEqual(before)

          yield* commands.invalidateDirectory()
          expect(yield* read).toEqual({ agent: "after", command: "after" })
          expect((yield* commands.list()).find((command) => command.name === "custom")?.template).toBe("after")
          expect(yield* readB).toEqual(before)

          yield* commands.invalidate()
          expect(yield* readB).toEqual({ agent: "before", command: "after" })
          expect(disposed).toEqual([])
        }),
      )
    }),
  ).pipe(Effect.provide(layer.pipe(Layer.provide(config))), Effect.provide(CrossSpawnSpawner.defaultLayer))
})
