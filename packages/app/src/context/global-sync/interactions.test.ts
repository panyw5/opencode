import { expect, test } from "bun:test"
import type { OpencodeClient, PermissionRequest, QuestionRequest } from "@opencode-ai/sdk/v2/client"
import { applyDirectoryEvent } from "./event-reducer"
import { applyInteractionEvent, createInteractionSync, finishInteraction } from "./interactions"
import { createSessionControllerHarness, deferred } from "./session-service-test-utils"

const directory = "/project"
const sessionID = "session"

function permission(id: string, title = id): PermissionRequest {
  return { id, sessionID, permission: title, patterns: [], always: [], metadata: {} }
}

function question(id: string, title = id): QuestionRequest {
  return { id, sessionID, questions: [{ header: title, question: title, options: [] }] }
}

function lists() {
  const permissions = deferred<{ data: PermissionRequest[] }>()
  const questions = deferred<{ data: QuestionRequest[] }>()
  const started = deferred<AbortSignal>()
  const sdk = () => ({
    permission: {
      list: (_: undefined, { signal }: { signal: AbortSignal }) => {
        started.resolve(signal)
        return permissions.promise
      },
    },
    question: { list: () => questions.promise },
  }) as unknown as OpencodeClient
  return { permissions, questions, started, sdk }
}

function setup(sync = createInteractionSync(), key = directory) {
  const { child } = createSessionControllerHarness({}, key)
  const scope = sync.scope(key, "backend-1")
  const event = (type: string, properties: unknown) => applyDirectoryEvent({
    event: { type, properties },
    interactionScope: () => scope,
    store: child[0],
    setStore: child[1],
    directory: key,
    push: () => {},
    loadLsp: () => {},
  })
  return { child, scope, event, sync, key }
}

test("same request ID in a different session survives a terminal event", async () => {
  const { sync, scope, child, event } = setup()
  event("permission.replied", {sessionID, requestID:"reused"})
  const response = lists()
  const pending = sync.refresh({ directory, child, valid: () => true, sdk: response.sdk }, scope)
  await response.started.promise
  response.permissions.resolve({data:[permission("reused"), {...permission("reused"),sessionID:"other"}]})
  response.questions.resolve({data:[]})
  await pending
  expect(child[0].permission[sessionID]?.length ?? 0).toBe(0)
  expect(child[0].permission.other?.[0].id).toBe("reused")
})

test("HTTP lists recover both kinds and preserve intervening SSE additions and updates", async () => {
  const { sync, scope, child, event } = setup()
  event("permission.asked", permission("update"))
  event("question.asked", question("update"))
  const response = lists()
  const input = { directory, child, valid: () => true, sdk: response.sdk }
  const pending = sync.refresh(input, scope)
  expect(sync.refresh(input, scope)).toBe(pending)
  await response.started.promise
  event("permission.asked", permission("update", "newer"))
  event("question.updated", { ...question("update", "newer"), timeoutPause: { remaining: 5000 } })
  event("question.asked", question("event-only"))
  response.permissions.resolve({ data: [permission("update"), permission("http-only")] })
  response.questions.resolve({ data: [question("update"), question("http-only")] })
  await pending
  expect(child[0].permission[sessionID]?.map((item) => item.permission)).toEqual(["http-only", "newer"])
  expect(child[0].question[sessionID]?.map((item) => item.questions[0]?.header)).toEqual(["event-only", "http-only", "newer"])
  expect(child[0].question[sessionID]?.[2]?.timeoutPause?.remaining).toBe(5000)
})

test("SSE and HTTP completion block stale lists and delayed events even for requests missing locally", async () => {
  const { sync, scope, child, event } = setup()
  event("permission.asked", permission("visible"))
  event("permission.asked", permission("other"))
  const response = lists()
  const pending = sync.refresh({ directory, child, valid: () => true, sdk: response.sdk }, scope)
  await response.started.promise
  finishInteraction(child, scope, "permission", sessionID, "visible")
  finishInteraction(child, scope, "permission", sessionID, "from-http")
  expect(child[0].permission[sessionID]?.map((item) => item.id)).toEqual(["other"])
  event("permission.replied", { sessionID, requestID: "from-sse" })
  event("question.rejected", { sessionID, requestID: "from-sse" })
  applyInteractionEvent({ type: "question.replied", properties: { sessionID, requestID: "from-unloaded" } }, undefined, () => scope)
  response.permissions.resolve({ data: [permission("visible"), permission("from-http"), permission("from-sse"), permission("other")] })
  response.questions.resolve({ data: [question("from-sse"), question("from-unloaded")] })
  await pending
  event("permission.asked", permission("from-sse"))
  event("question.asked", question("from-sse"))
  event("question.updated", question("from-unloaded"))
  expect(child[0].permission[sessionID]?.map((item) => item.id)).toEqual(["other"])
  expect(child[0].question[sessionID]).toBeUndefined()
})

test("an authoritative omission remains terminal even when the other list fails", async () => {
  const { sync, scope, child, event } = setup()
  event("question.asked", question("completed"))
  event("permission.asked", permission("still-pending"))
  const response = lists()
  const pending = sync.refresh({ directory, child, valid: () => true, sdk: response.sdk }, scope)
  await response.started.promise
  response.permissions.reject(new Error("offline"))
  response.questions.resolve({ data: [] })
  await expect(pending).rejects.toThrow("offline")
  event("question.asked", question("completed"))
  expect(child[0].question[sessionID]).toEqual([])
  expect(child[0].permission[sessionID]?.map((item) => item.id)).toEqual(["still-pending"])
})

test("recovery supersedes an older snapshot and isolates replaced stores and backend generations", async () => {
  const { sync, scope, child } = setup()
  const old = lists()
  let current = true
  const pending = sync.refresh({ directory, child, valid: () => current, sdk: old.sdk }, scope)
  const oldSignal = await old.started.promise
  finishInteraction(child, scope, "permission", sessionID, "same-id")
  const replacement = createSessionControllerHarness().child
  const newScope = sync.scope(directory, "backend-2")
  const fresh = lists()
  current = false
  const recovered = sync.refresh({ directory, child: replacement, valid: () => true, sdk: fresh.sdk }, newScope, true)
  await fresh.started.promise
  expect(oldSignal.aborted).toBe(true)
  fresh.permissions.resolve({ data: [permission("same-id")] })
  fresh.questions.resolve({ data: [question("new-backend")] })
  await recovered
  old.permissions.resolve({ data: [permission("old-backend")] })
  old.questions.resolve({ data: [question("old-backend")] })
  await pending
  expect(child[0].permission).toEqual({})
  expect(child[0].question).toEqual({})
  expect(replacement[0].permission[sessionID]?.[0]?.id).toBe("same-id")
  expect(replacement[0].question[sessionID]?.[0]?.id).toBe("new-backend")
})

test("refresh queues at most two active directories and uses one request for a queued recovery", async () => {
  const sync = createInteractionSync()
  const entry = (key: string) => {
    const { child, scope } = setup(sync, key)
    const response = lists()
    const input = { directory: key, child, valid: () => true, sdk: response.sdk }
    const running = sync.refresh(input, scope)
    const complete = () => {
      response.permissions.resolve({ data: [] })
      response.questions.resolve({ data: [] })
    }
    return { response, input, scope, running, complete }
  }
  const a = entry("/a")
  const b = entry("/b")
  const c = entry("/c")

  let thirdStarted = false
  void c.response.started.promise.then(() => { thirdStarted = true })
  await Promise.all([a.response.started.promise, b.response.started.promise])
  expect(thirdStarted).toBe(false)
  expect(sync.refresh(c.input, c.scope, true)).toBe(c.running)
  a.complete()
  await c.response.started.promise
  b.complete()
  c.complete()
  await Promise.all([a.running, b.running, c.running])
})
