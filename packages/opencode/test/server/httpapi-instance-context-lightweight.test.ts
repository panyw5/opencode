import { NodeHttpServer, NodeServices } from "@effect/platform-node"
import { AppFileSystem } from "@opencode-ai/core/filesystem"
import { describe, expect, test } from "bun:test"
import { Effect, Layer, Schema } from "effect"
import { HttpClient, HttpClientRequest, HttpRouter } from "effect/unstable/http"
import { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiError, HttpApiGroup } from "effect/unstable/httpapi"
import * as Socket from "effect/unstable/socket/Socket"
import path from "node:path"
import { Project } from "../../src/project/project"
import { LocationLifecycle } from "../../src/project/location-lifecycle"
import { InstanceLayer } from "../../src/project/instance-layer"
import { ProjectTask } from "../../src/project-task/service"
import * as ProjectTaskRepository from "../../src/project-task/repository"
import { RecentInfo } from "../../src/project-task/schema"
import { descriptionRelativePath } from "../../src/project-task/description-file"
import { Session } from "../../src/session/session"
import { ServerAuth } from "../../src/server/auth"
import { ExperimentalPaths } from "../../src/server/routes/instance/httpapi/groups/experimental"
import { ProjectTaskApi, ProjectTaskPaths } from "../../src/server/routes/instance/httpapi/groups/project-task"
import { QueryBoolean } from "../../src/server/routes/instance/httpapi/groups/query"
import { Authorization, authorizationLayer } from "../../src/server/routes/instance/httpapi/middleware/authorization"
import {
  canUseLightweightInstanceContext,
  instanceContextLayer,
  InstanceContextMiddleware,
  internalProjectRegistration,
} from "../../src/server/routes/instance/httpapi/middleware/instance-context"
import {
  WorkspaceRoutingMiddleware,
  workspaceRoutingLayer,
} from "../../src/server/routes/instance/httpapi/middleware/workspace-routing"
import { resetDatabase } from "../fixture/db"
import { disposeAllInstances, tmpdirScoped } from "../fixture/fixture"
import { workspaceLayerWithRuntimeFlags } from "../fixture/workspace"
import { testEffect } from "../lib/effect"

const testStateLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    yield* Effect.promise(() => resetDatabase())
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        await disposeAllInstances()
        await resetDatabase()
      }),
    )
  }),
)

const ProjectTaskExperimentalProbeApi = HttpApi.make("project-task-lightweight-probe")
  .addHttpApi(ProjectTaskApi)
  .add(ExperimentalApiReadSubset())

function ExperimentalApiReadSubset() {
  return HttpApiGroup.make("experimental")
    .add(
      HttpApiEndpoint.get("projectTasks", ExperimentalPaths.projectTasks, {
        query: Schema.Struct({ includeArchived: Schema.optional(QueryBoolean) }),
        success: Schema.Array(RecentInfo),
      }),
      HttpApiEndpoint.get("recentProjectTasks", ExperimentalPaths.projectTask, {
        query: Schema.Struct({
          limit: Schema.optional(
            Schema.NumberFromString.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 100 })),
          ),
        }),
        success: Schema.Array(RecentInfo),
      }),
    )
    .middleware(InstanceContextMiddleware)
    .middleware(WorkspaceRoutingMiddleware)
    .middleware(Authorization)
}

const it = testEffect(
  Layer.mergeAll(
    testStateLayer,
    NodeHttpServer.layerTest,
    NodeServices.layer,
    InstanceLayer.layer,
    Project.defaultLayer,
    Session.defaultLayer,
    AppFileSystem.defaultLayer,
    workspaceLayerWithRuntimeFlags({ experimentalWorkspaces: false }),
  ),
)

function serveProjectTaskLightweightProbe() {
  const fullContextCalls: Array<{ directory: string; purpose: string }> = []
  const spyLifecycleLayer = Layer.effect(
    LocationLifecycle.Service,
    Effect.gen(function* () {
      const real = yield* LocationLifecycle.Service
      return LocationLifecycle.Service.of({
        ...real,
        provide: (options, effect) => {
          fullContextCalls.push({ directory: options.directory, purpose: options.purpose })
          return real.provide(options, effect)
        },
      })
    }),
  ).pipe(Layer.provide(LocationLifecycle.layer.pipe(Layer.provide(InstanceLayer.layer), Layer.provide(AppFileSystem.defaultLayer))))

  const projectTaskHandlersLayer = HttpApiBuilder.group(
    ProjectTaskExperimentalProbeApi,
    "project-task",
    (handlers) =>
      Effect.gen(function* () {
        const tasks = yield* ProjectTask.Service
        const notFound = () => new HttpApiError.NotFound({})
        const badRequest = () => new HttpApiError.BadRequest({})
        return handlers
          .handle("list", (ctx) => tasks.list({ includeArchived: ctx.query.includeArchived }))
          .handle("create", (ctx) => tasks.create(ctx.payload).pipe(Effect.mapError(() => badRequest())))
          .handle("get", (ctx) => tasks.get(ctx.params.taskID).pipe(Effect.mapError(notFound)))
          .handle("detail", (ctx) => tasks.detail(ctx.params.taskID).pipe(Effect.mapError(notFound)))
          .handle("update", (ctx) =>
            tasks.update(ctx.params.taskID, ctx.payload).pipe(
              Effect.catchTags({
                "ProjectTask.NotFoundError": () => Effect.fail(notFound()),
                "ProjectTask.InvalidMountError": () => Effect.fail(badRequest()),
              }),
            ),
          )
          .handle("archive", (ctx) => tasks.archive(ctx.params.taskID).pipe(Effect.mapError(notFound)))
          .handle("mount", (ctx) =>
            tasks.mount({ sessionID: ctx.params.sessionID, taskID: ctx.payload.taskID }).pipe(
              Effect.flatMap((task) => (task ? Effect.succeed(task) : Effect.fail(badRequest()))),
              Effect.catchTags({
                "ProjectTask.NotFoundError": () => Effect.fail(notFound()),
                "ProjectTask.SessionNotFoundError": () => Effect.fail(notFound()),
                "ProjectTask.InvalidMountError": () => Effect.fail(badRequest()),
              }),
            ),
          )
          .handle("unmount", (ctx) =>
            tasks.mount({ sessionID: ctx.params.sessionID, taskID: null }).pipe(
              Effect.catchTags({
                "ProjectTask.NotFoundError": () => Effect.fail(notFound()),
                "ProjectTask.SessionNotFoundError": () => Effect.fail(notFound()),
                "ProjectTask.InvalidMountError": () => Effect.fail(notFound()),
              }),
            ),
          )
      }),
  )

  const experimentalHandlersLayer = HttpApiBuilder.group(
    ProjectTaskExperimentalProbeApi,
    "experimental",
    (handlers) =>
      Effect.succeed(
        handlers
          .handle("projectTasks", ({ query }) => ProjectTaskRepository.listGlobal(query))
          .handle("recentProjectTasks", ({ query }) => ProjectTaskRepository.recent(query.limit)),
      ),
  )

  const apiLayer = HttpApiBuilder.layer(ProjectTaskExperimentalProbeApi).pipe(
    Layer.provide([projectTaskHandlersLayer, experimentalHandlersLayer]),
    Layer.provide([
      ProjectTask.layer,
      authorizationLayer.pipe(Layer.provide(ServerAuth.Config.defaultLayer)),
      workspaceRoutingLayer.pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal)),
      instanceContextLayer.pipe(Layer.provide(spyLifecycleLayer)),
    ]),
    HttpRouter.serve,
    Layer.build,
  )

  return Effect.map(apiLayer, () => ({ fullContextCalls }))
}

describe("HttpApi lightweight instance context routes", () => {
  test("preserves internal project registration for background HTTP requests", () => {
    expect(internalProjectRegistration({ visibility: "internal", kind: "math" })).toEqual({
      visibility: "internal",
      kind: "math",
    })
    expect(internalProjectRegistration({ visibility: "user", kind: "math" })).toBeUndefined()
    expect(internalProjectRegistration(undefined)).toBeUndefined()
  })

  test("keeps session and project-task read routes on the lightweight path", () => {
    expect(canUseLightweightInstanceContext({ group: "session", endpoint: "list" })).toBe(true)
    expect(canUseLightweightInstanceContext({ group: "v2.session", endpoint: "sessions" })).toBe(true)
    expect(canUseLightweightInstanceContext({ group: "project-task", endpoint: "list" })).toBe(true)
    expect(canUseLightweightInstanceContext({ group: "project-task", endpoint: "get" })).toBe(true)
    expect(canUseLightweightInstanceContext({ group: "project-task", endpoint: "detail" })).toBe(true)
    expect(canUseLightweightInstanceContext({ group: "experimental", endpoint: "projectTasks" })).toBe(true)
    expect(canUseLightweightInstanceContext({ group: "experimental", endpoint: "recentProjectTasks" })).toBe(true)
  })

  test("keeps write and execution routes on the full instance path", () => {
    expect(canUseLightweightInstanceContext({ group: "session", endpoint: "create" })).toBe(false)
    expect(canUseLightweightInstanceContext({ group: "session", endpoint: "prompt" })).toBe(false)
    expect(canUseLightweightInstanceContext({ group: "session", endpoint: "shell" })).toBe(false)
    expect(canUseLightweightInstanceContext({ group: "v2.session", endpoint: "prompt" })).toBe(false)
    expect(canUseLightweightInstanceContext({ group: "project-task", endpoint: "create" })).toBe(false)
    expect(canUseLightweightInstanceContext({ group: "project-task", endpoint: "update" })).toBe(false)
    expect(canUseLightweightInstanceContext({ group: "project-task", endpoint: "archive" })).toBe(false)
    expect(canUseLightweightInstanceContext({ group: "project-task", endpoint: "mount" })).toBe(false)
    expect(canUseLightweightInstanceContext({ group: "project-task", endpoint: "unmount" })).toBe(false)
    expect(canUseLightweightInstanceContext({ group: "experimental", endpoint: "worktreeCreate" })).toBe(false)
    expect(canUseLightweightInstanceContext({ group: "experimental", endpoint: "consoleSwitch" })).toBe(false)
    expect(canUseLightweightInstanceContext({ group: "experimental", endpoint: "tool" })).toBe(false)
    expect(canUseLightweightInstanceContext({ group: "experimental", endpoint: "sessionBackground" })).toBe(false)
  })

  it.live("serves project-task reads without full instance bootstrap while enforcing isolation and keeping writes full", () =>
    Effect.gen(function* () {
      const dirA = yield* tmpdirScoped({ git: true })
      const dirB = yield* tmpdirScoped({ git: true })
      const internalDir = yield* tmpdirScoped({ git: true })
      const missingDir = path.join(dirA, "does-not-exist")

      const projA = yield* Project.use.fromDirectory(dirA, { visibility: "user" })
      const projB = yield* Project.use.fromDirectory(dirB, { visibility: "user" })
      const internalProj = yield* Project.use.fromDirectory(internalDir, { visibility: "internal", kind: "math" })
      const taskA = yield* ProjectTaskRepository.create(projA.project.id, { title: "Task A", description: "Body A" }, 100)
      yield* ProjectTaskRepository.create(internalProj.project.id, { title: "Internal Task" }, 200)

      const { fullContextCalls } = yield* serveProjectTaskLightweightProbe()
      const fs = yield* AppFileSystem.Service

      // 1. All read endpoints succeed without invoking LocationLifecycle.provide
      const globalList = yield* HttpClientRequest.get(`${ExperimentalPaths.projectTasks}?includeArchived=true`).pipe(
        HttpClientRequest.setHeader("x-opencode-directory", internalDir),
        HttpClient.execute,
      )
      expect(globalList.status).toBe(200)
      const globalTasks = (yield* globalList.json) as Array<{ id: string }>
      expect(globalTasks.map((t) => t.id)).toEqual([taskA.id])
      // Internal project stays internal after lightweight read
      expect((yield* Project.use.get(internalProj.project.id))?.visibility).toBe("internal")

      const recentList = yield* HttpClientRequest.get(`${ExperimentalPaths.projectTask}?limit=5`).pipe(
        HttpClientRequest.setHeader("x-opencode-directory", dirA),
        HttpClient.execute,
      )
      expect(recentList.status).toBe(200)
      expect(((yield* recentList.json) as Array<{ id: string }>).map((t) => t.id)).toEqual([taskA.id])

      const projectList = yield* HttpClientRequest.get(ProjectTaskPaths.list).pipe(
        HttpClientRequest.setHeader("x-opencode-directory", dirA),
        HttpClient.execute,
      )
      expect(projectList.status).toBe(200)
      expect(((yield* projectList.json) as Array<{ id: string }>).map((t) => t.id)).toEqual([taskA.id])

      const singleGet = yield* HttpClientRequest.get(`${ProjectTaskPaths.list}/${taskA.id}`).pipe(
        HttpClientRequest.setHeader("x-opencode-directory", dirA),
        HttpClient.execute,
      )
      expect(singleGet.status).toBe(200)

      const detailRes = yield* HttpClientRequest.get(`${ProjectTaskPaths.list}/${taskA.id}/detail`).pipe(
        HttpClientRequest.setHeader("x-opencode-directory", dirA),
        HttpClient.execute,
      )
      expect(detailRes.status).toBe(200)
      expect((yield* detailRes.json) as { id: string; workspaceDirectory?: string }).toMatchObject({
        id: taskA.id,
        workspaceDirectory: dirA,
      })

      // 2. Cross-project reads return 404 and do not leak or write files into Project B
      const crossGet = yield* HttpClientRequest.get(`${ProjectTaskPaths.list}/${taskA.id}`).pipe(
        HttpClientRequest.setHeader("x-opencode-directory", dirB),
        HttpClient.execute,
      )
      expect(crossGet.status).toBe(404)
      expect(yield* fs.existsSafe(path.join(dirB, descriptionRelativePath(taskA.id)))).toBe(false)

      const crossDetail = yield* HttpClientRequest.get(`${ProjectTaskPaths.list}/${taskA.id}/detail`).pipe(
        HttpClientRequest.setHeader("x-opencode-directory", dirB),
        HttpClient.execute,
      )
      expect(crossDetail.status).toBe(404)
      expect(yield* fs.existsSafe(path.join(dirB, descriptionRelativePath(taskA.id)))).toBe(false)

      // 3. Missing directory returns 404 DirectoryNotFound on lightweight reads
      const missingRes = yield* HttpClientRequest.get(ProjectTaskPaths.list).pipe(
        HttpClientRequest.setHeader("x-opencode-directory", missingDir),
        HttpClient.execute,
      )
      expect(missingRes.status).toBe(404)
      expect(yield* missingRes.json).toMatchObject({ name: "DirectoryNotFound" })

      // Confirm zero full instance bootstraps across all lightweight read & error requests
      expect(fullContextCalls).toHaveLength(0)

      // 4. Write routes stay on the full instance context path
      const createRes = yield* HttpClientRequest.post(ProjectTaskPaths.list).pipe(
        HttpClientRequest.setHeader("x-opencode-directory", dirB),
        HttpClientRequest.bodyJsonUnsafe({ title: "Created via full path", description: "Body B" }),
        HttpClient.execute,
      )
      expect(createRes.status).toBe(200)
      const created = (yield* createRes.json) as { id: string; projectID: string }
      expect(created.projectID).toBe(projB.project.id)
      expect(fullContextCalls).toHaveLength(1)

      const updateRes = yield* HttpClientRequest.patch(`${ProjectTaskPaths.list}/${created.id}`).pipe(
        HttpClientRequest.setHeader("x-opencode-directory", dirB),
        HttpClientRequest.bodyJsonUnsafe({ title: "Updated via full path" }),
        HttpClient.execute,
      )
      expect(updateRes.status).toBe(200)
      expect(fullContextCalls).toHaveLength(2)

      const archiveRes = yield* HttpClientRequest.delete(`${ProjectTaskPaths.list}/${created.id}`).pipe(
        HttpClientRequest.setHeader("x-opencode-directory", dirB),
        HttpClient.execute,
      )
      expect(archiveRes.status).toBe(200)
      expect(fullContextCalls).toHaveLength(3)

      // Mount / unmount write routes also stay on the full instance context path
      const mountRes = yield* HttpClientRequest.put("/session/ses_missing/project-task").pipe(
        HttpClientRequest.setHeader("x-opencode-directory", dirB),
        HttpClientRequest.bodyJsonUnsafe({ taskID: created.id }),
        HttpClient.execute,
      )
      expect(mountRes.status).toBe(404)
      expect(fullContextCalls).toHaveLength(4)

      const unmountRes = yield* HttpClientRequest.delete("/session/ses_missing/project-task").pipe(
        HttpClientRequest.setHeader("x-opencode-directory", dirB),
        HttpClient.execute,
      )
      expect(unmountRes.status).toBe(404)
      expect(fullContextCalls).toHaveLength(5)
    }),
  )
})
