import { Effect, Schema } from "effect"
import { Agent } from "@/agent/agent"
import { Config } from "@/config/config"
import { Provider } from "@/provider/provider"
import { Advisor } from "@/session/external-schema"
import { cliAdvisors } from "@/agent-backend/cli-protocol"
import { Session } from "@/session/session"
import { resolveAdvisorConfig } from "./external-cli"
import * as Tool from "./tool"
import DESCRIPTION from "./session_launch.txt"

const id = "session_launch"
const NonEmpty = Schema.String.check(Schema.isMinLength(1))
const Parameters = Schema.Struct({
  title: Schema.optional(NonEmpty),
  prompt: NonEmpty,
  target: Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("opencode"),
      agent: NonEmpty,
      model: Schema.optional(NonEmpty).annotate({ description: "OpenCode model as provider/model" }),
    }),
    Schema.Struct({
      kind: Schema.Literal("cli"),
      advisor: Schema.Literals(cliAdvisors),
      model: Schema.optional(NonEmpty),
    }),
    Schema.Struct({
      kind: Schema.Literal("acp"),
      advisor: Advisor,
      model: Schema.optional(NonEmpty).annotate({ description: "Exact model ID advertised by the ACP adapter" }),
    }),
  ]).annotate({ discriminator: "kind" }),
})

export const SessionLaunchTool = Tool.define(
  id,
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const agents = yield* Agent.Service
    const provider = yield* Provider.Service
    const config = yield* Config.Service

    const execute = Effect.fn("SessionLaunchTool.execute")(function* (
      { target, title, prompt }: typeof Parameters.Type,
      ctx: Tool.Context,
    ) {
      if (!ctx.launchPrompt) return yield* Effect.fail(new Error("session_launch requires an OpenCode prompt runner"))
      if (!prompt.trim() || title?.trim() === "" || target.model?.trim() === "") {
        return yield* Effect.fail(new Error("prompt, title, and model must not be blank when provided"))
      }

      const caller = yield* sessions.get(ctx.sessionID)
      const name = target.kind === "opencode" ? target.agent : target.advisor
      const pattern = `${target.kind}:${name}`
      yield* ctx.ask({
        permission: id,
        patterns: [pattern],
        always: [pattern],
        metadata: { target, title: title?.trim(), directory: caller.directory },
      })

      const input = {
        title: title?.trim(),
        workspaceID: caller.workspaceID ?? null,
        permission: caller.permission?.filter((rule) => rule.action !== "allow"),
      }
      const parts = [{ type: "text" as const, text: prompt }]
      const start = ctx.launchPrompt
      const session = yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          if (target.kind !== "opencode") {
            const info = yield* restore(config.get())
            if (target.kind === "acp" && info.agent_backends?.[target.advisor]?.type !== "acp") {
              return yield* Effect.fail(new Error(`${target.advisor} is not configured for ACP`))
            }
            if (resolveAdvisorConfig(target.advisor, info)?.enabled === false) {
              return yield* Effect.fail(new Error(`${target.advisor} integration is disabled`))
            }
            const created = yield* sessions.create({
              ...input,
              channel: { kind: target.kind, advisor: target.advisor, model: target.model },
            })
            yield* start({ sessionID: created.id, parts })
            return created
          }

          const agent = yield* restore(agents.get(target.agent))
          if (!agent || agent.hidden) return yield* Effect.fail(new Error(`Unknown or hidden agent: ${target.agent}`))
          if (target.model && !/^[^/]+\/.+$/.test(target.model)) {
            return yield* Effect.fail(new Error("An OpenCode model must use the provider/model format"))
          }
          const model = target.model ? Provider.parseModel(target.model) : agent.model
          if (model) yield* restore(provider.getModel(model.providerID, model.modelID))
          const created = yield* sessions.create({
            ...input,
            agent: agent.name,
            model: model && { id: model.modelID, providerID: model.providerID },
          })
          yield* start({ sessionID: created.id, parts, agent: agent.name, model })
          return created
        }),
      )
      const result = {
        session_id: session.id,
        title: session.title,
        directory: session.directory,
        project_id: session.projectID,
        target,
        status: "scheduled" as const,
      }
      return {
        title: `Launched session: ${session.title}`,
        metadata: result,
        data: result,
        output: JSON.stringify(result, null, 2),
      }
    })

    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: typeof Parameters.Type, ctx: Tool.Context) => execute(params, ctx).pipe(Effect.orDie),
    }
  }),
)
