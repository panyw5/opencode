import { expect, test } from "bun:test"
import { forkJournalKey, graphNodeScope, graphViewKey, unscopedPendingRequest } from "./scope"

test("workspace is part of graph view and pending fork identities without changing old local journal keys", () => {
  const base = {
    server: "http://controller",
    domain: "opencode",
    directory: "/project",
    scope: "project" as const,
    focus: "ses_same",
    relations: "fork",
  }
  expect(graphViewKey(base)).not.toBe(graphViewKey({ ...base, workspace: "wrk_a" }))
  expect(graphViewKey({ ...base, workspace: "wrk_a" })).not.toBe(graphViewKey({ ...base, workspace: "wrk_b" }))
  expect(forkJournalKey(base.server, base.domain, base.focus)).toBe(
    JSON.stringify([base.server, base.domain, base.focus]),
  )
  expect(forkJournalKey(base.server, base.domain, base.focus, "wrk_a")).not.toBe(
    forkJournalKey(base.server, base.domain, base.focus),
  )
  expect(forkJournalKey(base.server, base.domain, base.focus, "wrk_a")).not.toBe(
    forkJournalKey(base.server, base.domain, base.focus, "wrk_b"),
  )
})

test("node details and anchor actions use the trusted endpoint workspace and actual directory", () => {
  const scope = { directory: "/control", workspace: "wrk_current" }
  expect(graphNodeScope(scope, { directory: "/remote", workspaceID: "wrk_endpoint" })).toEqual({
    directory: "/remote",
    workspace: "wrk_endpoint",
  })
  expect(graphNodeScope(scope, { directory: "/remote" })).toEqual({ directory: "/remote", workspace: "wrk_current" })
  expect(graphNodeScope({ directory: "/local" }, {})).toEqual({ directory: "/local", workspace: undefined })
})

test("a legacy unknown-scope pending request cannot be silently ignored to create another remote branch", () => {
  const local = forkJournalKey("server", "domain", "ses_a")
  const remote = forkJournalKey("server", "domain", "ses_a", "wrk_a")
  const entries = { [local]: { request: { requestID: "old-request" } } }
  expect(unscopedPendingRequest(entries, "server", "domain", "ses_a")).toBeUndefined()
  expect(unscopedPendingRequest(entries, "server", "domain", "ses_a", "wrk_a")).toBe("old-request")
  expect(unscopedPendingRequest(entries, "other", "domain", "ses_a", "wrk_a")).toBeUndefined()
  expect(
    unscopedPendingRequest(
      { ...entries, [remote]: { request: { requestID: "scoped-request" } } },
      "server",
      "domain",
      "ses_a",
      "wrk_a",
    ),
  ).toBeUndefined()
})
