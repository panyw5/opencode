import { test, expect } from "bun:test"
import os from "os"
import { Cause, Deferred, Effect, Exit, Fiber, Layer } from "effect"
import { Agent } from "../../src/agent/agent"
import { Bus } from "../../src/bus"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { type IMTransport, NormalizedMessage, Target, messageRecordID } from "../../src/im/model"
import { IM } from "../../src/im/service"
import { registry, transportCapabilities } from "../../src/im/transport"
import { Permission } from "../../src/permission"
import { askConsult, type ConsultMode } from "../../src/tool/consult-permission"
import { PermissionID } from "../../src/permission/schema"
import { InstanceBootstrap } from "../../src/project/bootstrap-service"
import { InstanceStore } from "../../src/project/instance-store"
import { TestInstance, tmpdirScoped } from "../fixture/fixture"
import { pollWithTimeout, testEffect } from "../lib/effect"
import { MessageID, SessionID } from "../../src/session/schema"
import { ScheduledTaskUnattended } from "../../src/scheduled-task/unattended"
import { InstanceState } from "../../src/effect/instance-state"
import { Database } from "../../src/storage/db"
import { PermissionTable } from "../../src/session/session.sql"
import { PermissionScopeTable } from "../../src/permission/scope.sql"

const bus = Bus.layer
const noopBootstrap = Layer.succeed(InstanceBootstrap.Service, InstanceBootstrap.Service.of({ run: Effect.void }))
const env = Layer.mergeAll(
  Permission.layer.pipe(Layer.provide(bus)),
  bus,
  CrossSpawnSpawner.defaultLayer,
  InstanceStore.defaultLayer.pipe(Layer.provide(noopBootstrap)),
)
const it = testEffect(env)
const itBuild = testEffect(Layer.mergeAll(env, Agent.defaultLayer))
const itIM = testEffect(Layer.mergeAll(env, IM.defaultLayer))
const explicitConsultPermissions = ["external_consult_write", "external_consult_operation"] as const

test("only an explicit delegated write grant can authorize external writes", () => {
  const write = "external_consult_write"
  const scope = "kiro:/one"
  const broad = Permission.fromConfig({ "*": "allow", "external_*": "allow", kiro_consult: "allow" })
  expect(Permission.evaluate(write, scope, broad).action).toBe("ask")
  expect(Permission.evaluate(write, scope, Permission.fromConfig({ [write]: "deny" }), broad).action).toBe("deny")
  expect(Permission.evaluate(write, scope, broad, Permission.fromConfig({ [write]: "allow" })).action).toBe("allow")
  expect(Permission.evaluate("kiro_consult", scope, broad).action).toBe("allow")
})

it.instance("consult grants are scoped to mode, advisor and directory and respect later denials", () =>
  Effect.gen(function* () {
    const service = yield* Permission.Service
    const sessionID = SessionID.make("session_consult_scope")
    const run = (advisor: string, cwd: string, mode: ConsultMode, action: "ask" | "deny" = "ask") =>
      askConsult(
        {
          ask: (input) =>
            service
              .ask({
                ...input,
                sessionID,
                ruleset: [
                  { permission: `${advisor}_consult`, pattern: "*", action: "allow" },
                  { permission: "external_consult_write", pattern: "*", action },
                ],
              })
              .pipe(Effect.orDie),
        },
        advisor,
        cwd,
        mode,
        "prompt",
        {},
      )

    yield* run("kiro", "/one", "read-only")
    const pending = yield* Effect.forkChild(run("kiro", "/one", "workspace-write"))
    const [request] = yield* waitForPending(1)
    expect(request.permission).toBe("external_consult_write")
    expect(request.always).toEqual(["kiro:/one"])
    expect(request.metadata.enforcement).toBe("prompt")
    yield* service.reply({ requestID: request.id, reply: "always" })
    yield* Fiber.join(pending)
    yield* run("kiro", "/one", "workspace-write")
    expect(yield* fail(run("kiro", "/one", "workspace-write", "deny"))).toBeInstanceOf(Permission.DeniedError)
    for (const [advisor, cwd] of [
      ["kiro", "/two"],
      ["codex", "/one"],
    ] as const) {
      const error = yield* fail(
        run(advisor, cwd, "workspace-write").pipe(Effect.provideService(ScheduledTaskUnattended.ContextRef, true)),
      )
      expect(error).toBeInstanceOf(Permission.DeniedError)
    }
  }),
)

const rejectAll = (message?: string) =>
  Effect.gen(function* () {
    const permission = yield* Permission.Service
    for (const req of yield* permission.list()) {
      yield* permission.reply({
        requestID: req.id,
        reply: "reject",
        message,
      })
    }
  })

const waitForPending = (count: number) =>
  Effect.gen(function* () {
    const permission = yield* Permission.Service
    return yield* Effect.gen(function* () {
      while (true) {
        const list = yield* permission.list()
        if (list.length === count) return list
        yield* Effect.sleep("10 millis")
      }
    }).pipe(
      Effect.timeoutOrElse({
        duration: "1 second",
        orElse: () => Effect.fail(new Error(`timed out waiting for ${count} pending permission request(s)`)),
      }),
    )
  })

const fail = <A, E, R>(self: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const exit = yield* self.pipe(Effect.exit)
    if (Exit.isFailure(exit)) return Cause.squash(exit.cause)
    throw new Error("expected permission effect to fail")
  })

const ask = (input: Parameters<Permission.Interface["ask"]>[0]) =>
  Effect.gen(function* () {
    const permission = yield* Permission.Service
    return yield* permission.ask(input)
  })

const reply = (input: Parameters<Permission.Interface["reply"]>[0]) =>
  Effect.gen(function* () {
    const permission = yield* Permission.Service
    return yield* permission.reply(input)
  })

const list = () =>
  Effect.gen(function* () {
    const permission = yield* Permission.Service
    return yield* permission.list()
  })

for (const permission of explicitConsultPermissions) {
  itBuild.instance(
    `Build wildcard allows still require approval for ${permission} and remembered approval respects deny`,
    () =>
      Effect.gen(function* () {
        const agent = yield* Agent.Service
        const build = yield* agent.get("build")
        const plan = yield* agent.get("plan")
        const scope = "kiro:/one"
        const request = {
          sessionID: SessionID.make("session_consult_build"),
          permission,
          patterns: [scope],
          metadata: {},
          always: [scope],
          ruleset: build.permission,
        }
        expect(Permission.evaluate("kiro_consult", "/one", build.permission).action).toBe("allow")
        const scheduled = ask(request).pipe(Effect.provideService(ScheduledTaskUnattended.ContextRef, true))
        expect(yield* fail(scheduled)).toBeInstanceOf(Permission.DeniedError)
        expect(yield* list()).toEqual([])

        const pending = yield* Effect.forkChild(ask(request))
        const [approval] = yield* waitForPending(1)
        expect(approval.permission).toBe(permission)
        yield* reply({ requestID: approval.id, reply: "always" })
        yield* Fiber.join(pending)
        yield* scheduled
        expect(yield* fail(ask({ ...request, ruleset: plan.permission }))).toBeInstanceOf(Permission.DeniedError)
      }),
    { config: { permission: { "*": "allow", "external_*": "allow", kiro_consult: "allow" } } },
  )

  itIM.instance(`IM replies to the original message when ${permission} is denied`, () =>
    Effect.gen(function* () {
      const im = yield* IM.Service
      const channelName = `permission-test-${crypto.randomUUID()}`
      const eventID = "original-message"
      const target = {
        platform: "feishu",
        channelName,
        scope: "chat",
        conversationID: "original-chat",
        replyTo: eventID,
      } as const
      const sent: Array<Parameters<IMTransport["sendText"]>[0]> = []
      const transport: IMTransport = {
        platform: "feishu",
        channelName,
        capabilities: transportCapabilities("feishu"),
        sendText: async (message) => {
          sent.push(message)
          return { providerMessageID: "receipt" }
        },
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => registry.register(transport)),
        () => Effect.sync(() => registry.unregister(channelName, transport)),
      )
      const inbound = yield* im.ingest({
        message: new NormalizedMessage({
          id: messageRecordID("feishu", channelName, eventID),
          platform: "feishu",
          channelName,
          eventID,
          target: new Target(target),
          text: "probe",
        }),
      })
      const scope = "kiro:/one"
      const broad = Permission.fromConfig({ "*": "allow", "external_*": "allow", kiro_consult: "allow" })
      const request = (ruleset: Permission.Ruleset, callID: string) =>
        ask({
          sessionID: SessionID.make("session_consult_im"),
          permission,
          patterns: [scope],
          metadata: {},
          always: [scope],
          tool: { messageID: MessageID.make("msg_consult_im"), callID },
          ruleset,
        }).pipe(
          Effect.provideService(ScheduledTaskUnattended.IMContextRef, true),
          Effect.provideService(ScheduledTaskUnattended.IMMessageRef, inbound.message.id),
        )

      const implicitDenial = request(broad, "implicit-denial")
      expect(yield* fail(implicitDenial)).toBeInstanceOf(Permission.DeniedError)
      expect(yield* fail(implicitDenial)).toBeInstanceOf(Permission.DeniedError)
      expect(sent).toHaveLength(1)
      const deny = Permission.fromConfig({ [permission]: "deny" })
      expect(yield* fail(request(Permission.merge(broad, deny), "explicit-denial"))).toBeInstanceOf(
        Permission.DeniedError,
      )
      expect(sent).toHaveLength(2)
      const allow = Permission.fromConfig({ [permission]: { [scope]: "allow" } })
      yield* request(Permission.merge(broad, allow), "explicit-allow")

      expect(sent).toHaveLength(2)
      for (const receipt of sent) {
        expect(receipt.target).toEqual(target)
        expect(receipt.text).toContain(permission)
      }
      expect(yield* list()).toEqual([])
    }),
  )
}

it.instance(
  "loads explicit scopes in global, project, then location precedence",
  () =>
    Effect.gen(function* () {
      Database.use((db) => db.delete(PermissionScopeTable).run())
      yield* Effect.addFinalizer(() => Effect.sync(() => Database.use((db) => db.delete(PermissionScopeTable).run())))
      const ctx = yield* InstanceState.context
      yield* Permission.setScopedRules({ scope: "global" }, [{ permission: "bash", pattern: "*", action: "allow" }])
      yield* Permission.setScopedRules({ scope: "project", projectID: ctx.project.id }, [
        { permission: "bash", pattern: "*", action: "deny" },
      ])
      yield* Permission.setScopedRules({ scope: "location", locationID: ctx.location.id }, [
        { permission: "bash", pattern: "*", action: "allow" },
      ])

      yield* ask({
        sessionID: SessionID.make("session_scoped_allow"),
        permission: "bash",
        patterns: ["pwd"],
        metadata: {},
        always: [],
        ruleset: [],
      })
      expect(yield* list()).toHaveLength(0)
    }),
  { git: true },
)

it.instance(
  "ignores legacy project permission rows without explicit scope",
  () =>
    Effect.gen(function* () {
      Database.use((db) => db.delete(PermissionScopeTable).run())
      const ctx = yield* InstanceState.context
      Database.use((db) =>
        db
          .insert(PermissionTable)
          .values({
            project_id: ctx.project.id,
            data: [{ permission: "bash", pattern: "*", action: "allow" }],
            time_created: Date.now(),
            time_updated: Date.now(),
          })
          .run(),
      )

      const fiber = yield* ask({
        sessionID: SessionID.make("session_legacy_fail_closed"),
        permission: "bash",
        patterns: ["pwd"],
        metadata: {},
        always: [],
        ruleset: [],
      }).pipe(Effect.forkScoped)
      const pending = yield* waitForPending(1)
      expect(pending).toHaveLength(1)
      yield* reply({ requestID: pending[0].id, reply: "reject" })
      const exit = yield* Fiber.await(fiber)
      expect(Exit.isFailure(exit)).toBe(true)
    }),
  { git: true },
)

// fromConfig tests

it.instance("one operation that needs two permissions raises a single prompt and keeps both rule sets", () =>
  Effect.gen(function* () {
    const service = yield* Permission.Service
    const sessionID = SessionID.make("session_combined")
    const delegation = { id: "dlg_combined", advisor: "kiro" }
    const operation = (tool: "allow" | "ask" | "deny") =>
      service.ask({
        sessionID,
        permission: "external_consult_operation",
        patterns: ["kiro:execute:/repo"],
        always: [],
        metadata: {},
        delegation,
        requires: [{ permission: "external_agent_tool", patterns: ["run"] }],
        ruleset: [{ permission: "external_agent_tool", pattern: "*", action: tool }],
      })

    // A deny on the folded tool layer still denies, without any prompt.
    expect(yield* fail(operation("deny"))).toBeInstanceOf(Permission.DeniedError)
    expect(yield* service.list()).toHaveLength(0)

    for (const tool of ["ask", "allow"] as const) {
      const pending = yield* Effect.forkChild(operation(tool))
      const requests = yield* waitForPending(1)
      expect(requests.map((item) => item.permission)).toEqual(["external_consult_operation"])
      // The server-minted delegation identity travels with the request.
      expect(requests[0]?.delegation).toEqual(delegation)
      yield* service.reply({ requestID: requests[0]!.id, reply: "once" })
      yield* Fiber.join(pending)
    }
  }),
)

it.instance("an explicit grant on the main permission still prompts when the folded layer asks", () =>
  Effect.gen(function* () {
    const service = yield* Permission.Service
    const pending = yield* Effect.forkChild(
      service.ask({
        sessionID: SessionID.make("session_combined_allow"),
        permission: "external_consult_operation",
        patterns: ["kiro:execute:/repo"],
        always: [],
        metadata: {},
        requires: [{ permission: "external_agent_tool", patterns: ["run"] }],
        ruleset: [{ permission: "external_consult_operation", pattern: "*", action: "allow" }],
      }),
    )
    const requests = yield* waitForPending(1)
    expect(requests[0]?.permission).toBe("external_consult_operation")
    expect(requests[0]?.delegation).toBeUndefined()
    yield* service.reply({ requestID: requests[0]!.id, reply: "once" })
    yield* Fiber.join(pending)
  }),
)

test("fromConfig - string value becomes wildcard rule", () => {
  const result = Permission.fromConfig({ bash: "allow" })
  expect(result).toEqual([{ permission: "bash", pattern: "*", action: "allow" }])
})

test("fromConfig - object value converts to rules array", () => {
  const result = Permission.fromConfig({ bash: { "*": "allow", rm: "deny" } })
  expect(result).toEqual([
    { permission: "bash", pattern: "*", action: "allow" },
    { permission: "bash", pattern: "rm", action: "deny" },
  ])
})

test("fromConfig - mixed string and object values", () => {
  const result = Permission.fromConfig({
    bash: { "*": "allow", rm: "deny" },
    edit: "allow",
    webfetch: "ask",
  })
  expect(result).toEqual([
    { permission: "bash", pattern: "*", action: "allow" },
    { permission: "bash", pattern: "rm", action: "deny" },
    { permission: "edit", pattern: "*", action: "allow" },
    { permission: "webfetch", pattern: "*", action: "ask" },
  ])
})

test("fromConfig - empty object", () => {
  const result = Permission.fromConfig({})
  expect(result).toEqual([])
})

test("fromConfig - expands tilde to home directory", () => {
  const result = Permission.fromConfig({ external_directory: { "~/projects/*": "allow" } })
  expect(result).toEqual([{ permission: "external_directory", pattern: `${os.homedir()}/projects/*`, action: "allow" }])
})

test("fromConfig - expands $HOME to home directory", () => {
  const result = Permission.fromConfig({ external_directory: { "$HOME/projects/*": "allow" } })
  expect(result).toEqual([{ permission: "external_directory", pattern: `${os.homedir()}/projects/*`, action: "allow" }])
})

test("fromConfig - expands $HOME without trailing slash", () => {
  const result = Permission.fromConfig({ external_directory: { $HOME: "allow" } })
  expect(result).toEqual([{ permission: "external_directory", pattern: os.homedir(), action: "allow" }])
})

test("fromConfig - does not expand tilde in middle of path", () => {
  const result = Permission.fromConfig({ external_directory: { "/some/~/path": "allow" } })
  expect(result).toEqual([{ permission: "external_directory", pattern: "/some/~/path", action: "allow" }])
})

// Permission precedence follows config insertion order. `evaluate()` uses the
// last matching rule, so later config entries intentionally override earlier
// entries even when a wildcard appears after a specific permission.

test("fromConfig - preserves top-level config key order", () => {
  const wildcardFirst = Permission.fromConfig({ "*": "deny", bash: "allow" })
  const specificFirst = Permission.fromConfig({ bash: "allow", "*": "deny" })

  expect(wildcardFirst.map((r) => r.permission)).toEqual(["*", "bash"])
  expect(specificFirst.map((r) => r.permission)).toEqual(["bash", "*"])

  expect(Permission.evaluate("bash", "ls", wildcardFirst).action).toBe("allow")
  expect(Permission.evaluate("bash", "ls", specificFirst).action).toBe("deny")
})

test("fromConfig - wildcard acts as fallback when it appears before specifics", () => {
  const ruleset = Permission.fromConfig({ "*": "ask", bash: "allow" })
  expect(Permission.evaluate("edit", "foo.ts", ruleset).action).toBe("ask")
  expect(Permission.evaluate("bash", "ls", ruleset).action).toBe("allow")
})

test("fromConfig - top-level ordering is not sorted by wildcard specificity", () => {
  const ruleset = Permission.fromConfig({
    bash: "allow",
    "*": "ask",
    edit: "deny",
    "mcp_*": "allow",
  })
  expect(ruleset.map((r) => r.permission)).toEqual(["bash", "*", "edit", "mcp_*"])
})

test("fromConfig - sub-pattern insertion order inside a tool key is preserved", () => {
  const ruleset = Permission.fromConfig({ bash: { "*": "deny", "git *": "allow" } })
  expect(ruleset.map((r) => r.pattern)).toEqual(["*", "git *"])
  expect(Permission.evaluate("bash", "rm foo", ruleset).action).toBe("deny")
  expect(Permission.evaluate("bash", "git status", ruleset).action).toBe("allow")
})

test("fromConfig - documented fallback-first example", () => {
  const ruleset = Permission.fromConfig({ "*": "ask", bash: "allow", edit: "deny" })
  expect(Permission.evaluate("bash", "ls", ruleset).action).toBe("allow")
  expect(Permission.evaluate("edit", "foo.ts", ruleset).action).toBe("deny")
  expect(Permission.evaluate("read", "foo.ts", ruleset).action).toBe("ask")
})

test("fromConfig - expands exact tilde to home directory", () => {
  const result = Permission.fromConfig({ external_directory: { "~": "allow" } })
  expect(result).toEqual([{ permission: "external_directory", pattern: os.homedir(), action: "allow" }])
})

test("evaluate - matches expanded tilde pattern", () => {
  const ruleset = Permission.fromConfig({ external_directory: { "~/projects/*": "allow" } })
  const result = Permission.evaluate("external_directory", `${os.homedir()}/projects/file.txt`, ruleset)
  expect(result.action).toBe("allow")
})

test("evaluate - matches expanded $HOME pattern", () => {
  const ruleset = Permission.fromConfig({ external_directory: { "$HOME/projects/*": "allow" } })
  const result = Permission.evaluate("external_directory", `${os.homedir()}/projects/file.txt`, ruleset)
  expect(result.action).toBe("allow")
})

// merge tests

test("merge - simple concatenation", () => {
  const result = Permission.merge(
    [{ permission: "bash", pattern: "*", action: "allow" }],
    [{ permission: "bash", pattern: "*", action: "deny" }],
  )
  expect(result).toEqual([
    { permission: "bash", pattern: "*", action: "allow" },
    { permission: "bash", pattern: "*", action: "deny" },
  ])
})

test("merge - adds new permission", () => {
  const result = Permission.merge(
    [{ permission: "bash", pattern: "*", action: "allow" }],
    [{ permission: "edit", pattern: "*", action: "deny" }],
  )
  expect(result).toEqual([
    { permission: "bash", pattern: "*", action: "allow" },
    { permission: "edit", pattern: "*", action: "deny" },
  ])
})

test("merge - concatenates rules for same permission", () => {
  const result = Permission.merge(
    [{ permission: "bash", pattern: "foo", action: "ask" }],
    [{ permission: "bash", pattern: "*", action: "deny" }],
  )
  expect(result).toEqual([
    { permission: "bash", pattern: "foo", action: "ask" },
    { permission: "bash", pattern: "*", action: "deny" },
  ])
})

test("merge - multiple rulesets", () => {
  const result = Permission.merge(
    [{ permission: "bash", pattern: "*", action: "allow" }],
    [{ permission: "bash", pattern: "rm", action: "ask" }],
    [{ permission: "edit", pattern: "*", action: "allow" }],
  )
  expect(result).toEqual([
    { permission: "bash", pattern: "*", action: "allow" },
    { permission: "bash", pattern: "rm", action: "ask" },
    { permission: "edit", pattern: "*", action: "allow" },
  ])
})

test("merge - empty ruleset does nothing", () => {
  const result = Permission.merge([{ permission: "bash", pattern: "*", action: "allow" }], [])
  expect(result).toEqual([{ permission: "bash", pattern: "*", action: "allow" }])
})

test("merge - preserves rule order", () => {
  const result = Permission.merge(
    [
      { permission: "edit", pattern: "src/*", action: "allow" },
      { permission: "edit", pattern: "src/secret/*", action: "deny" },
    ],
    [{ permission: "edit", pattern: "src/secret/ok.ts", action: "allow" }],
  )
  expect(result).toEqual([
    { permission: "edit", pattern: "src/*", action: "allow" },
    { permission: "edit", pattern: "src/secret/*", action: "deny" },
    { permission: "edit", pattern: "src/secret/ok.ts", action: "allow" },
  ])
})

test("merge - config permission overrides default ask", () => {
  const defaults: Permission.Ruleset = [{ permission: "*", pattern: "*", action: "ask" }]
  const config: Permission.Ruleset = [{ permission: "bash", pattern: "*", action: "allow" }]
  const merged = Permission.merge(defaults, config)

  expect(Permission.evaluate("bash", "ls", merged).action).toBe("allow")
  expect(Permission.evaluate("edit", "foo.ts", merged).action).toBe("ask")
})

test("merge - config ask overrides default allow", () => {
  const defaults: Permission.Ruleset = [{ permission: "bash", pattern: "*", action: "allow" }]
  const config: Permission.Ruleset = [{ permission: "bash", pattern: "*", action: "ask" }]
  const merged = Permission.merge(defaults, config)

  expect(Permission.evaluate("bash", "ls", merged).action).toBe("ask")
})

// evaluate tests

test("evaluate - exact pattern match", () => {
  const result = Permission.evaluate("bash", "rm", [{ permission: "bash", pattern: "rm", action: "deny" }])
  expect(result.action).toBe("deny")
})

test("evaluate - wildcard pattern match", () => {
  const result = Permission.evaluate("bash", "rm", [{ permission: "bash", pattern: "*", action: "allow" }])
  expect(result.action).toBe("allow")
})

test("evaluate - last matching rule wins", () => {
  const result = Permission.evaluate("bash", "rm", [
    { permission: "bash", pattern: "*", action: "allow" },
    { permission: "bash", pattern: "rm", action: "deny" },
  ])
  expect(result.action).toBe("deny")
})

test("evaluate - last matching rule wins (wildcard after specific)", () => {
  const result = Permission.evaluate("bash", "rm", [
    { permission: "bash", pattern: "rm", action: "deny" },
    { permission: "bash", pattern: "*", action: "allow" },
  ])
  expect(result.action).toBe("allow")
})

test("evaluate - glob pattern match", () => {
  const result = Permission.evaluate("edit", "src/foo.ts", [{ permission: "edit", pattern: "src/*", action: "allow" }])
  expect(result.action).toBe("allow")
})

test("evaluate - last matching glob wins", () => {
  const result = Permission.evaluate("edit", "src/components/Button.tsx", [
    { permission: "edit", pattern: "src/*", action: "deny" },
    { permission: "edit", pattern: "src/components/*", action: "allow" },
  ])
  expect(result.action).toBe("allow")
})

test("evaluate - order matters for specificity", () => {
  const result = Permission.evaluate("edit", "src/components/Button.tsx", [
    { permission: "edit", pattern: "src/components/*", action: "allow" },
    { permission: "edit", pattern: "src/*", action: "deny" },
  ])
  expect(result.action).toBe("deny")
})

test("evaluate - unknown permission returns ask", () => {
  const result = Permission.evaluate("unknown_tool", "anything", [
    { permission: "bash", pattern: "*", action: "allow" },
  ])
  expect(result.action).toBe("ask")
})

test("evaluate - empty ruleset returns ask", () => {
  const result = Permission.evaluate("bash", "rm", [])
  expect(result.action).toBe("ask")
})

test("evaluate - no matching pattern returns ask", () => {
  const result = Permission.evaluate("edit", "etc/passwd", [{ permission: "edit", pattern: "src/*", action: "allow" }])
  expect(result.action).toBe("ask")
})

test("evaluate - empty rules array returns ask", () => {
  const result = Permission.evaluate("bash", "rm", [])
  expect(result.action).toBe("ask")
})

test("evaluate - multiple matching patterns, last wins", () => {
  const result = Permission.evaluate("edit", "src/secret.ts", [
    { permission: "edit", pattern: "*", action: "ask" },
    { permission: "edit", pattern: "src/*", action: "allow" },
    { permission: "edit", pattern: "src/secret.ts", action: "deny" },
  ])
  expect(result.action).toBe("deny")
})

test("evaluate - non-matching patterns are skipped", () => {
  const result = Permission.evaluate("edit", "src/foo.ts", [
    { permission: "edit", pattern: "*", action: "ask" },
    { permission: "edit", pattern: "test/*", action: "deny" },
    { permission: "edit", pattern: "src/*", action: "allow" },
  ])
  expect(result.action).toBe("allow")
})

test("evaluate - exact match at end wins over earlier wildcard", () => {
  const result = Permission.evaluate("bash", "/bin/rm", [
    { permission: "bash", pattern: "*", action: "allow" },
    { permission: "bash", pattern: "/bin/rm", action: "deny" },
  ])
  expect(result.action).toBe("deny")
})

test("evaluate - wildcard at end overrides earlier exact match", () => {
  const result = Permission.evaluate("bash", "/bin/rm", [
    { permission: "bash", pattern: "/bin/rm", action: "deny" },
    { permission: "bash", pattern: "*", action: "allow" },
  ])
  expect(result.action).toBe("allow")
})

// wildcard permission tests

test("evaluate - wildcard permission matches any permission", () => {
  const result = Permission.evaluate("bash", "rm", [{ permission: "*", pattern: "*", action: "deny" }])
  expect(result.action).toBe("deny")
})

test("evaluate - wildcard permission with specific pattern", () => {
  const result = Permission.evaluate("bash", "rm", [{ permission: "*", pattern: "rm", action: "deny" }])
  expect(result.action).toBe("deny")
})

test("evaluate - glob permission pattern", () => {
  const result = Permission.evaluate("mcp_server_tool", "anything", [
    { permission: "mcp_*", pattern: "*", action: "allow" },
  ])
  expect(result.action).toBe("allow")
})

test("evaluate - specific permission and wildcard permission combined", () => {
  const result = Permission.evaluate("bash", "rm", [
    { permission: "*", pattern: "*", action: "deny" },
    { permission: "bash", pattern: "*", action: "allow" },
  ])
  expect(result.action).toBe("allow")
})

test("evaluate - wildcard permission does not match when specific exists", () => {
  const result = Permission.evaluate("edit", "src/foo.ts", [
    { permission: "*", pattern: "*", action: "deny" },
    { permission: "edit", pattern: "src/*", action: "allow" },
  ])
  expect(result.action).toBe("allow")
})

test("evaluate - multiple matching permission patterns combine rules", () => {
  const result = Permission.evaluate("mcp_dangerous", "anything", [
    { permission: "*", pattern: "*", action: "ask" },
    { permission: "mcp_*", pattern: "*", action: "allow" },
    { permission: "mcp_dangerous", pattern: "*", action: "deny" },
  ])
  expect(result.action).toBe("deny")
})

test("evaluate - wildcard permission fallback for unknown tool", () => {
  const result = Permission.evaluate("unknown_tool", "anything", [
    { permission: "*", pattern: "*", action: "ask" },
    { permission: "bash", pattern: "*", action: "allow" },
  ])
  expect(result.action).toBe("ask")
})

test("evaluate - later wildcard permission can override earlier specific permission", () => {
  const result = Permission.evaluate("bash", "rm", [
    { permission: "bash", pattern: "*", action: "allow" },
    { permission: "*", pattern: "*", action: "deny" },
  ])
  expect(result.action).toBe("deny")
})

test("evaluate - merges multiple rulesets", () => {
  const config: Permission.Ruleset = [{ permission: "bash", pattern: "*", action: "allow" }]
  const approved: Permission.Ruleset = [{ permission: "bash", pattern: "rm", action: "deny" }]
  const result = Permission.evaluate("bash", "rm", config, approved)
  expect(result.action).toBe("deny")
})

// disabled tests

test("disabled - returns empty set when all tools allowed", () => {
  const result = Permission.disabled(["bash", "edit", "read"], [{ permission: "*", pattern: "*", action: "allow" }])
  expect(result.size).toBe(0)
})

test("disabled - disables tool when denied", () => {
  const result = Permission.disabled(
    ["bash", "edit", "read"],
    [
      { permission: "*", pattern: "*", action: "allow" },
      { permission: "bash", pattern: "*", action: "deny" },
    ],
  )
  expect(result.has("bash")).toBe(true)
  expect(result.has("edit")).toBe(false)
  expect(result.has("read")).toBe(false)
})

test("disabled - disables edit/write/apply_patch when edit denied", () => {
  const result = Permission.disabled(
    ["edit", "write", "apply_patch", "bash"],
    [
      { permission: "*", pattern: "*", action: "allow" },
      { permission: "edit", pattern: "*", action: "deny" },
    ],
  )
  expect(result.has("edit")).toBe(true)
  expect(result.has("write")).toBe(true)
  expect(result.has("apply_patch")).toBe(true)
  expect(result.has("bash")).toBe(false)
})

test("disabled - does not disable when partially denied", () => {
  const result = Permission.disabled(
    ["bash"],
    [
      { permission: "bash", pattern: "*", action: "allow" },
      { permission: "bash", pattern: "rm *", action: "deny" },
    ],
  )
  expect(result.has("bash")).toBe(false)
})

test("disabled - does not disable when action is ask", () => {
  const result = Permission.disabled(["bash", "edit"], [{ permission: "*", pattern: "*", action: "ask" }])
  expect(result.size).toBe(0)
})

test("disabled - does not disable when specific allow after wildcard deny", () => {
  const result = Permission.disabled(
    ["bash"],
    [
      { permission: "bash", pattern: "*", action: "deny" },
      { permission: "bash", pattern: "echo *", action: "allow" },
    ],
  )
  expect(result.has("bash")).toBe(false)
})

test("disabled - does not disable when wildcard allow after deny", () => {
  const result = Permission.disabled(
    ["bash"],
    [
      { permission: "bash", pattern: "rm *", action: "deny" },
      { permission: "bash", pattern: "*", action: "allow" },
    ],
  )
  expect(result.has("bash")).toBe(false)
})

test("disabled - disables multiple tools", () => {
  const result = Permission.disabled(
    ["bash", "edit", "webfetch"],
    [
      { permission: "bash", pattern: "*", action: "deny" },
      { permission: "edit", pattern: "*", action: "deny" },
      { permission: "webfetch", pattern: "*", action: "deny" },
    ],
  )
  expect(result.has("bash")).toBe(true)
  expect(result.has("edit")).toBe(true)
  expect(result.has("webfetch")).toBe(true)
})

test("disabled - wildcard permission denies all tools", () => {
  const result = Permission.disabled(["bash", "edit", "read"], [{ permission: "*", pattern: "*", action: "deny" }])
  expect(result.has("bash")).toBe(true)
  expect(result.has("edit")).toBe(true)
  expect(result.has("read")).toBe(true)
})

test("disabled - specific allow overrides wildcard deny", () => {
  const result = Permission.disabled(
    ["bash", "edit", "read"],
    [
      { permission: "*", pattern: "*", action: "deny" },
      { permission: "bash", pattern: "*", action: "allow" },
    ],
  )
  expect(result.has("bash")).toBe(false)
  expect(result.has("edit")).toBe(true)
  expect(result.has("read")).toBe(true)
})

// ask tests

it.instance(
  "ask - resolves immediately when action is allow",
  () =>
    Effect.gen(function* () {
      const result = yield* ask({
        sessionID: SessionID.make("session_test"),
        permission: "bash",
        patterns: ["ls"],
        metadata: {},
        always: [],
        ruleset: [{ permission: "bash", pattern: "*", action: "allow" }],
      })
      expect(result).toBeUndefined()
    }),
  { git: true },
)

it.instance(
  "ask - throws DeniedError when action is deny",
  () =>
    Effect.gen(function* () {
      const err = yield* fail(
        ask({
          sessionID: SessionID.make("session_test"),
          permission: "bash",
          patterns: ["rm -rf /"],
          metadata: {},
          always: [],
          ruleset: [{ permission: "bash", pattern: "*", action: "deny" }],
        }),
      )
      expect(err).toBeInstanceOf(Permission.DeniedError)
    }),
  { git: true },
)

it.instance(
  "ask - stays pending when action is ask",
  () =>
    Effect.gen(function* () {
      const fiber = yield* ask({
        sessionID: SessionID.make("session_test"),
        permission: "bash",
        patterns: ["ls"],
        metadata: {},
        always: [],
        ruleset: [{ permission: "bash", pattern: "*", action: "ask" }],
      }).pipe(Effect.forkScoped)

      expect(yield* waitForPending(1)).toHaveLength(1)
      yield* rejectAll()
      yield* Fiber.await(fiber)
    }),
  { git: true },
)

it.instance(
  "scheduled modes isolate approval decisions for the same session and respect explicit denials",
  () =>
    Effect.gen(function* () {
      const service = yield* Permission.Service
      const request = (action: "ask" | "deny" = "ask") =>
        ask({
          sessionID: SessionID.make("session_scheduled_modes"),
          permission: "external_directory",
          patterns: ["/tmp/outside"],
          metadata: {},
          always: [],
          ruleset: [{ permission: "external_directory", pattern: "*", action }],
        })
      const mode = ScheduledTaskUnattended.ModeRef
      yield* request().pipe(Effect.provideService(mode, "auto-all"))
      expect(yield* fail(request("deny").pipe(Effect.provideService(mode, "auto-all")))).toBeInstanceOf(
        Permission.DeniedError,
      )
      expect(yield* fail(request().pipe(Effect.provideService(mode, "auto-internal")))).toBeInstanceOf(
        Permission.DeniedError,
      )
      const pending = yield* Effect.forkChild(request().pipe(Effect.provideService(mode, "user")))
      const [approval] = yield* waitForPending(1)
      expect(approval.metadata.scheduledPermissionMode).toBe("user")
      yield* service.reply({ requestID: approval.id, reply: "once" })
      yield* Fiber.join(pending)
      expect(yield* mode).toBeUndefined()
    }),
  { git: true },
)

it.instance(
  "ask - unattended mode allows workspace-local ask without persisting approval",
  () =>
    Effect.gen(function* () {
      yield* ask({
        sessionID: SessionID.make("session_scheduled"),
        permission: "bash",
        patterns: ["git status"],
        metadata: {},
        always: [],
        ruleset: [{ permission: "bash", pattern: "*", action: "ask" }],
      }).pipe(Effect.provideService(ScheduledTaskUnattended.ContextRef, true))
      expect(yield* list()).toEqual([])
    }),
  { git: true },
)

it.instance(
  "ask - unattended mode always denies external directory access",
  () =>
    Effect.gen(function* () {
      const err = yield* fail(
        ask({
          sessionID: SessionID.make("session_scheduled"),
          permission: "external_directory",
          patterns: ["/tmp/outside"],
          metadata: {},
          always: [],
          ruleset: [{ permission: "external_directory", pattern: "*", action: "allow" }],
        }).pipe(Effect.provideService(ScheduledTaskUnattended.ContextRef, true)),
      )
      expect(err).toBeInstanceOf(Permission.DeniedError)
      expect(yield* list()).toEqual([])
    }),
  { git: true },
)

for (const action of ["ask", "deny"] as const) {
  it.instance(
    `ask - IM external directory ${action} respects explicit rules without persisting approval`,
    () =>
      Effect.gen(function* () {
        const ruleset = [{ permission: "external_directory", pattern: "*", action }]
        const request = ask({
          sessionID: SessionID.make("session_im"),
          permission: "external_directory",
          patterns: ["/tmp/outside"],
          metadata: {},
          always: ["*"],
          ruleset,
        }).pipe(
          Effect.provideService(ScheduledTaskUnattended.ContextRef, true),
          Effect.provideService(ScheduledTaskUnattended.IMContextRef, true),
        )
        if (action === "deny") expect(yield* fail(request)).toBeInstanceOf(Permission.DeniedError)
        else yield* request
        expect(ruleset).toEqual([{ permission: "external_directory", pattern: "*", action }])
        expect(yield* list()).toEqual([])
        expect(yield* ScheduledTaskUnattended.IMContextRef).toBe(false)
        expect(yield* ScheduledTaskUnattended.ContextRef).toBe(false)
      }),
    { git: true },
  )
}

it.instance(
  "ask - adds request to pending list",
  () =>
    Effect.gen(function* () {
      const fiber = yield* ask({
        sessionID: SessionID.make("session_test"),
        permission: "bash",
        patterns: ["ls"],
        metadata: { cmd: "ls" },
        always: ["ls"],
        tool: {
          messageID: MessageID.make("msg_test"),
          callID: "call_test",
        },
        ruleset: [],
      }).pipe(Effect.forkScoped)

      const items = yield* waitForPending(1)
      expect(items).toHaveLength(1)
      expect(items[0]).toMatchObject({
        sessionID: SessionID.make("session_test"),
        permission: "bash",
        patterns: ["ls"],
        metadata: { cmd: "ls" },
        always: ["ls"],
        tool: {
          messageID: MessageID.make("msg_test"),
          callID: "call_test",
        },
      })

      yield* rejectAll()
      yield* Fiber.await(fiber)
    }),
  { git: true },
)

it.instance(
  "ask - publishes asked event",
  () =>
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const seen = yield* Deferred.make<Permission.Request>()
      const unsub = yield* bus.subscribeCallback(Permission.Event.Asked, (event) => {
        Deferred.doneUnsafe(seen, Effect.succeed(event.properties))
      })
      yield* Effect.addFinalizer(() => Effect.sync(unsub))

      const fiber = yield* ask({
        sessionID: SessionID.make("session_test"),
        permission: "bash",
        patterns: ["ls"],
        metadata: { cmd: "ls" },
        always: ["ls"],
        tool: {
          messageID: MessageID.make("msg_test"),
          callID: "call_test",
        },
        ruleset: [],
      }).pipe(Effect.forkScoped)

      expect(yield* waitForPending(1)).toHaveLength(1)
      expect(
        yield* Deferred.await(seen).pipe(
          Effect.timeoutOrElse({
            duration: "1 second",
            orElse: () => Effect.fail(new Error("timed out waiting for permission asked event")),
          }),
        ),
      ).toMatchObject({
        sessionID: SessionID.make("session_test"),
        permission: "bash",
        patterns: ["ls"],
      })

      yield* rejectAll()
      yield* Fiber.await(fiber)
    }),
  { git: true },
)

// reply tests

it.instance(
  "reply - once resolves the pending ask",
  () =>
    Effect.gen(function* () {
      const fiber = yield* ask({
        id: PermissionID.make("per_test1"),
        sessionID: SessionID.make("session_test"),
        permission: "bash",
        patterns: ["ls"],
        metadata: {},
        always: [],
        ruleset: [],
      }).pipe(Effect.forkScoped)

      yield* waitForPending(1)
      yield* reply({ requestID: PermissionID.make("per_test1"), reply: "once" })
      yield* Fiber.join(fiber)
    }),
  { git: true },
)

it.instance(
  "reply - reject throws RejectedError",
  () =>
    Effect.gen(function* () {
      const fiber = yield* ask({
        id: PermissionID.make("per_test2"),
        sessionID: SessionID.make("session_test"),
        permission: "bash",
        patterns: ["ls"],
        metadata: {},
        always: [],
        ruleset: [],
      }).pipe(Effect.forkScoped)

      yield* waitForPending(1)
      yield* reply({ requestID: PermissionID.make("per_test2"), reply: "reject" })

      const exit = yield* Fiber.await(fiber)
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) expect(Cause.squash(exit.cause)).toBeInstanceOf(Permission.RejectedError)
    }),
  { git: true },
)

it.instance(
  "reply - reject with message throws CorrectedError",
  () =>
    Effect.gen(function* () {
      const fiber = yield* ask({
        id: PermissionID.make("per_test2b"),
        sessionID: SessionID.make("session_test"),
        permission: "bash",
        patterns: ["ls"],
        metadata: {},
        always: [],
        ruleset: [],
      }).pipe(Effect.forkScoped)

      yield* waitForPending(1)
      yield* reply({
        requestID: PermissionID.make("per_test2b"),
        reply: "reject",
        message: "Use a safer command",
      })

      const exit = yield* Fiber.await(fiber)
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        const err = Cause.squash(exit.cause)
        expect(err).toBeInstanceOf(Permission.CorrectedError)
        expect(String(err)).toContain("Use a safer command")
      }
    }),
  { git: true },
)

it.instance(
  "reply - always persists approval and resolves",
  () =>
    Effect.gen(function* () {
      const fiber = yield* ask({
        id: PermissionID.make("per_test3"),
        sessionID: SessionID.make("session_test"),
        permission: "bash",
        patterns: ["ls"],
        metadata: {},
        always: ["ls"],
        ruleset: [],
      }).pipe(Effect.forkScoped)

      yield* waitForPending(1)
      yield* reply({ requestID: PermissionID.make("per_test3"), reply: "always" })
      yield* Fiber.join(fiber)

      const result = yield* ask({
        sessionID: SessionID.make("session_test2"),
        permission: "bash",
        patterns: ["ls"],
        metadata: {},
        always: [],
        ruleset: [],
      })
      expect(result).toBeUndefined()
    }),
  { git: true },
)

it.instance(
  "reply - reject cancels all pending for same session",
  () =>
    Effect.gen(function* () {
      const a = yield* ask({
        id: PermissionID.make("per_test4a"),
        sessionID: SessionID.make("session_same"),
        permission: "bash",
        patterns: ["ls"],
        metadata: {},
        always: [],
        ruleset: [],
      }).pipe(Effect.forkScoped)

      const b = yield* ask({
        id: PermissionID.make("per_test4b"),
        sessionID: SessionID.make("session_same"),
        permission: "edit",
        patterns: ["foo.ts"],
        metadata: {},
        always: [],
        ruleset: [],
      }).pipe(Effect.forkScoped)

      yield* waitForPending(2)
      yield* reply({ requestID: PermissionID.make("per_test4a"), reply: "reject" })

      const [ea, eb] = yield* Effect.all([Fiber.await(a), Fiber.await(b)])
      expect(Exit.isFailure(ea)).toBe(true)
      expect(Exit.isFailure(eb)).toBe(true)
      if (Exit.isFailure(ea)) expect(Cause.squash(ea.cause)).toBeInstanceOf(Permission.RejectedError)
      if (Exit.isFailure(eb)) expect(Cause.squash(eb.cause)).toBeInstanceOf(Permission.RejectedError)
    }),
  { git: true },
)

it.instance(
  "reply - always resolves matching pending requests in same session",
  () =>
    Effect.gen(function* () {
      const a = yield* ask({
        id: PermissionID.make("per_test5a"),
        sessionID: SessionID.make("session_same"),
        permission: "bash",
        patterns: ["ls"],
        metadata: {},
        always: ["ls"],
        ruleset: [],
      }).pipe(Effect.forkScoped)

      const b = yield* ask({
        id: PermissionID.make("per_test5b"),
        sessionID: SessionID.make("session_same"),
        permission: "bash",
        patterns: ["ls"],
        metadata: {},
        always: [],
        ruleset: [],
      }).pipe(Effect.forkScoped)

      yield* waitForPending(2)
      yield* reply({ requestID: PermissionID.make("per_test5a"), reply: "always" })

      yield* Fiber.join(a)
      yield* Fiber.join(b)
      expect(yield* list()).toHaveLength(0)
    }),
  { git: true },
)

it.instance(
  "reply - always keeps other session pending",
  () =>
    Effect.gen(function* () {
      const a = yield* ask({
        id: PermissionID.make("per_test6a"),
        sessionID: SessionID.make("session_a"),
        permission: "bash",
        patterns: ["ls"],
        metadata: {},
        always: ["ls"],
        ruleset: [],
      }).pipe(Effect.forkScoped)

      const b = yield* ask({
        id: PermissionID.make("per_test6b"),
        sessionID: SessionID.make("session_b"),
        permission: "bash",
        patterns: ["ls"],
        metadata: {},
        always: [],
        ruleset: [],
      }).pipe(Effect.forkScoped)

      yield* waitForPending(2)
      yield* reply({ requestID: PermissionID.make("per_test6a"), reply: "always" })

      yield* Fiber.join(a)
      expect((yield* list()).map((item) => item.id)).toEqual([PermissionID.make("per_test6b")])

      yield* rejectAll()
      yield* Fiber.await(b)
    }),
  { git: true },
)

it.instance(
  "reply - publishes replied event",
  () =>
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const seen = yield* Deferred.make<{ sessionID: SessionID; requestID: PermissionID; reply: Permission.Reply }>()

      const fiber = yield* ask({
        id: PermissionID.make("per_test7"),
        sessionID: SessionID.make("session_test"),
        permission: "bash",
        patterns: ["ls"],
        metadata: {},
        always: [],
        ruleset: [],
      }).pipe(Effect.forkScoped)

      yield* waitForPending(1)

      const unsub = yield* bus.subscribeCallback(Permission.Event.Replied, (event) => {
        Deferred.doneUnsafe(seen, Effect.succeed(event.properties))
      })
      yield* Effect.addFinalizer(() => Effect.sync(unsub))

      yield* reply({ requestID: PermissionID.make("per_test7"), reply: "once" })
      yield* Fiber.join(fiber)
      expect(
        yield* Deferred.await(seen).pipe(
          Effect.timeoutOrElse({
            duration: "1 second",
            orElse: () => Effect.fail(new Error("timed out waiting for permission replied event")),
          }),
        ),
      ).toEqual({
        sessionID: SessionID.make("session_test"),
        requestID: PermissionID.make("per_test7"),
        reply: "once",
      })
    }),
  { git: true },
)

it.live("permission requests stay isolated by directory", () =>
  Effect.gen(function* () {
    const one = yield* tmpdirScoped({ git: true })
    const two = yield* tmpdirScoped({ git: true })
    const store = yield* InstanceStore.Service

    const a = yield* store
      .provide(
        { directory: one },
        ask({
          id: PermissionID.make("per_dir_a"),
          sessionID: SessionID.make("session_dir_a"),
          permission: "bash",
          patterns: ["ls"],
          metadata: {},
          always: [],
          ruleset: [],
        }),
      )
      .pipe(Effect.forkScoped)

    const b = yield* store
      .provide(
        { directory: two },
        ask({
          id: PermissionID.make("per_dir_b"),
          sessionID: SessionID.make("session_dir_b"),
          permission: "bash",
          patterns: ["pwd"],
          metadata: {},
          always: [],
          ruleset: [],
        }),
      )
      .pipe(Effect.forkScoped)

    const onePending = yield* store.provide({ directory: one }, waitForPending(1))
    const twoPending = yield* store.provide({ directory: two }, waitForPending(1))

    expect(onePending).toHaveLength(1)
    expect(twoPending).toHaveLength(1)
    expect(onePending[0].id).toBe(PermissionID.make("per_dir_a"))
    expect(twoPending[0].id).toBe(PermissionID.make("per_dir_b"))

    yield* store.provide({ directory: one }, reply({ requestID: onePending[0].id, reply: "reject" }))
    yield* store.provide({ directory: two }, reply({ requestID: twoPending[0].id, reply: "reject" }))

    yield* Fiber.await(a)
    yield* Fiber.await(b)
  }),
)

it.instance(
  "pending permission rejects on instance dispose",
  () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const store = yield* InstanceStore.Service
      const fiber = yield* ask({
        id: PermissionID.make("per_dispose"),
        sessionID: SessionID.make("session_dispose"),
        permission: "bash",
        patterns: ["ls"],
        metadata: {},
        always: [],
        ruleset: [],
      }).pipe(Effect.forkScoped)

      expect(yield* waitForPending(1)).toHaveLength(1)
      const ctx = yield* store.load({ directory: test.directory })
      yield* store.dispose(ctx)

      const exit = yield* Fiber.await(fiber)
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) expect(Cause.squash(exit.cause)).toBeInstanceOf(Permission.RejectedError)
    }),
  { git: true },
)

it.instance(
  "pending permission rejects on instance reload",
  () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const store = yield* InstanceStore.Service
      const fiber = yield* ask({
        id: PermissionID.make("per_reload"),
        sessionID: SessionID.make("session_reload"),
        permission: "bash",
        patterns: ["ls"],
        metadata: {},
        always: [],
        ruleset: [],
      }).pipe(Effect.forkScoped)

      expect(yield* waitForPending(1)).toHaveLength(1)
      yield* store.reload({ directory: test.directory })

      const exit = yield* Fiber.await(fiber)
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) expect(Cause.squash(exit.cause)).toBeInstanceOf(Permission.RejectedError)
    }),
  { git: true },
)

it.instance(
  "reply - fails for unknown requestID",
  () =>
    Effect.gen(function* () {
      const exit = yield* reply({ requestID: PermissionID.make("per_unknown"), reply: "once" }).pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        expect(Cause.squash(exit.cause)).toMatchObject({ _tag: "Permission.NotFoundError", requestID: "per_unknown" })
      }
      expect(yield* list()).toHaveLength(0)
    }),
  { git: true },
)

it.instance(
  "ask - checks all patterns and stops on first deny",
  () =>
    Effect.gen(function* () {
      const err = yield* fail(
        ask({
          sessionID: SessionID.make("session_test"),
          permission: "bash",
          patterns: ["echo hello", "rm -rf /"],
          metadata: {},
          always: [],
          ruleset: [
            { permission: "bash", pattern: "*", action: "allow" },
            { permission: "bash", pattern: "rm *", action: "deny" },
          ],
        }),
      )
      expect(err).toBeInstanceOf(Permission.DeniedError)
    }),
  { git: true },
)

it.instance(
  "ask - allows all patterns when all match allow rules",
  () =>
    Effect.gen(function* () {
      const result = yield* ask({
        sessionID: SessionID.make("session_test"),
        permission: "bash",
        patterns: ["echo hello", "ls -la", "pwd"],
        metadata: {},
        always: [],
        ruleset: [{ permission: "bash", pattern: "*", action: "allow" }],
      })
      expect(result).toBeUndefined()
    }),
  { git: true },
)

it.instance(
  "ask - should deny even when an earlier pattern is ask",
  () =>
    Effect.gen(function* () {
      const err = yield* fail(
        ask({
          sessionID: SessionID.make("session_test"),
          permission: "bash",
          patterns: ["echo hello", "rm -rf /"],
          metadata: {},
          always: [],
          ruleset: [
            { permission: "bash", pattern: "echo *", action: "ask" },
            { permission: "bash", pattern: "rm *", action: "deny" },
          ],
        }),
      )

      expect(err).toBeInstanceOf(Permission.DeniedError)
      expect(yield* list()).toHaveLength(0)
    }),
  { git: true },
)

it.instance(
  "ask - abort should clear pending request",
  () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const store = yield* InstanceStore.Service

      const fiber = yield* ask({
        id: PermissionID.make("per_reload"),
        sessionID: SessionID.make("session_reload"),
        permission: "bash",
        patterns: ["ls"],
        metadata: {},
        always: [],
        ruleset: [{ permission: "bash", pattern: "*", action: "ask" }],
      }).pipe(Effect.forkScoped)

      const pending = yield* waitForPending(1)
      expect(pending).toHaveLength(1)
      yield* store.reload({ directory: test.directory })

      const exit = yield* Fiber.await(fiber)
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) expect(Cause.squash(exit.cause)).toBeInstanceOf(Permission.RejectedError)
    }),
  { git: true },
)

// Bus callbacks run asynchronously in publish order; a sentinel published
// after the action proves every earlier event has already been delivered.
const drainReplied = (seen: ReadonlyArray<{ requestID: PermissionID }>) =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const marker = PermissionID.make("per_sentinel")
    yield* bus.publish(Permission.Event.Replied, {
      sessionID: SessionID.make("session_sentinel"),
      requestID: marker,
      reply: "reject",
    })
    yield* pollWithTimeout(
      Effect.sync(() => (seen.some((item) => item.requestID === marker) ? true : undefined)),
      "sentinel replied event was not delivered",
    )
    return seen.filter((item) => item.requestID !== marker)
  })

it.instance(
  "withdrawing an unanswered ask publishes exactly one replied event and blocks late replies",
  () =>
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const seen: Array<{ requestID: PermissionID; reply: Permission.Reply }> = []
      const unsub = yield* bus.subscribeCallback(Permission.Event.Replied, (event) => {
        seen.push({ requestID: event.properties.requestID, reply: event.properties.reply })
      })
      yield* Effect.addFinalizer(() => Effect.sync(unsub))

      const fiber = yield* ask({
        id: PermissionID.make("per_withdraw"),
        sessionID: SessionID.make("session_withdraw"),
        permission: "bash",
        patterns: ["ls"],
        metadata: {},
        always: [],
        ruleset: [],
      }).pipe(Effect.forkScoped)
      yield* waitForPending(1)

      yield* Fiber.interrupt(fiber)
      expect(yield* list()).toHaveLength(0)
      const late = yield* reply({ requestID: PermissionID.make("per_withdraw"), reply: "once" }).pipe(Effect.exit)
      expect(Exit.isFailure(late)).toBe(true)
      expect(yield* drainReplied(seen)).toEqual([{ requestID: PermissionID.make("per_withdraw"), reply: "reject" }])
    }),
  { git: true },
)

it.instance(
  "an answered ask that is later interrupted does not publish a second replied event",
  () =>
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const seen: Array<{ requestID: PermissionID; reply: Permission.Reply }> = []
      const unsub = yield* bus.subscribeCallback(Permission.Event.Replied, (event) => {
        seen.push({ requestID: event.properties.requestID, reply: event.properties.reply })
      })
      yield* Effect.addFinalizer(() => Effect.sync(unsub))

      const fiber = yield* ask({
        id: PermissionID.make("per_answered"),
        sessionID: SessionID.make("session_answered"),
        permission: "bash",
        patterns: ["ls"],
        metadata: {},
        always: [],
        ruleset: [],
      }).pipe(Effect.forkScoped)
      yield* waitForPending(1)

      yield* reply({ requestID: PermissionID.make("per_answered"), reply: "once" })
      yield* Fiber.interrupt(fiber)
      expect(yield* drainReplied(seen)).toEqual([{ requestID: PermissionID.make("per_answered"), reply: "once" }])
    }),
  { git: true },
)
