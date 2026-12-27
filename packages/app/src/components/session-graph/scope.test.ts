import { expect, test } from "bun:test"
import { graphNodeScope } from "./scope"

test("node details and anchor actions use the trusted endpoint workspace and actual directory", () => {
  const scope = { directory: "/control", workspace: "wrk_current" }
  expect(graphNodeScope(scope, { directory: "/remote", workspaceID: "wrk_endpoint" })).toEqual({
    directory: "/remote",
    workspace: "wrk_endpoint",
  })
  expect(graphNodeScope(scope, { directory: "/remote" })).toEqual({ directory: "/remote", workspace: "wrk_current" })
  expect(graphNodeScope({ directory: "/local" }, {})).toEqual({ directory: "/local", workspace: undefined })
})
