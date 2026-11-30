import { describe, expect, test } from "bun:test"
import {
  collectIssueIDs,
  markCurrentNotifications,
  planIssueRestore,
  shouldNotifySuccessfulTurn,
  shouldNotifyTurnComplete,
  type Notification,
  type RestorableIssue,
} from "./notification-state"

describe("notification", () => {
  test("idle is not success: suppress failure, cancellation and incomplete-turn completion notices", () => {
    expect(shouldNotifySuccessfulTurn({ role: "assistant", finish: "stop" })).toBe(true)
    expect(shouldNotifySuccessfulTurn({ role: "assistant", finish: "stop", error: { name: "APIError" } })).toBe(false)
    expect(shouldNotifySuccessfulTurn({ role: "assistant", error: { name: "MessageAbortedError" } })).toBe(false)
    expect(shouldNotifySuccessfulTurn({ role: "assistant", finish: "tool-calls" })).toBe(false)
    expect(shouldNotifySuccessfulTurn(undefined)).toBe(false)
  })
  test("viewing the current session does not silently consume actionable issues", () => {
    const item: Notification = {
      type: "error",
      issueID: "issue-1",
      session: "session-1",
      directory: "/project",
      time: 1,
      viewed: false,
      error: { name: "UnknownError", data: { message: "Login required" } },
    }
    expect(markCurrentNotifications([item], "session-1", "/project")[0].viewed).toBe(false)
  })
  test("marks only matching session notifications in the active directory as viewed", () => {
    const list: Notification[] = [
      { type: "turn-complete", time: 1, viewed: false, session: "a", directory: "/x" },
      {
        type: "error",
        time: 2,
        viewed: false,
        session: "a",
        directory: "/y",
        error: { name: "UnknownError", data: { message: "boom" } },
      },
      { type: "turn-complete", time: 3, viewed: false, session: "b", directory: "/x" },
      { type: "turn-complete", time: 4, viewed: true, session: "a", directory: "/x" },
    ]

    const next = markCurrentNotifications(list, "a", "/x")

    expect(next).not.toBe(list)
    expect(next[0]?.viewed).toBe(true)
    expect(next[1]?.viewed).toBe(false)
    expect(next[2]?.viewed).toBe(false)
    expect(next[3]?.viewed).toBe(true)
  })

  test("returns the original list when nothing matches", () => {
    const list: Notification[] = [{ type: "turn-complete", time: 1, viewed: false, session: "a", directory: "/x" }]

    expect(markCurrentNotifications(list, "b", "/x")).toBe(list)
    expect(markCurrentNotifications(list, "a", "/y")).toBe(list)
  })

  test("skips turn-complete notifications for archived sessions", () => {
    expect(shouldNotifyTurnComplete({ time: { created: 1, updated: 2 } })).toBe(true)
    expect(shouldNotifyTurnComplete({ time: { created: 1, updated: 2, archived: 3 } })).toBe(false)
  })

  test("skips turn-complete notifications for child sessions", () => {
    expect(shouldNotifyTurnComplete({ parentID: "ses_parent", time: { created: 1, updated: 2 } })).toBe(false)
  })

  test("collectIssueIDs extracts unique issue IDs from error notifications only", () => {
    const list: Notification[] = [
      { type: "turn-complete", time: 1, viewed: false, session: "s1", directory: "/a" },
      { type: "question", time: 2, viewed: false, session: "s1", directory: "/a" },
      {
        type: "error",
        time: 3,
        viewed: false,
        session: "s1",
        directory: "/a",
        error: { name: "UnknownError", data: { message: "no issue id" } },
      },
      {
        type: "error",
        issueID: "iss_1",
        time: 4,
        viewed: false,
        session: "s1",
        directory: "/a",
        error: { name: "UnknownError", data: { message: "err 1" } },
      },
      {
        type: "error",
        issueID: "iss_1",
        time: 5,
        viewed: false,
        session: "s1",
        directory: "/a",
        error: { name: "UnknownError", data: { message: "err 1 dup" } },
      },
      {
        type: "error",
        issueID: "iss_2",
        time: 6,
        viewed: false,
        session: "s2",
        directory: "/b",
        error: { name: "UnknownError", data: { message: "err 2" } },
      },
    ]

    expect(collectIssueIDs(list)).toEqual(["iss_1", "iss_2"])
  })

  test("planIssueRestore appends unseen issues, skips read/acked ones, and backfills locally viewed issues", () => {
    const issues: RestorableIssue[] = [
      {
        id: "iss_perm",
        source: "permission",
        directory: "/a",
        sessionID: "s1",
        updatedAt: 100,
        message: "perm",
      },
      {
        id: "iss_new",
        source: "session",
        directory: "/a",
        sessionID: "s1",
        updatedAt: 200,
        message: "brand new error",
      },
      {
        id: "iss_read",
        source: "session",
        directory: "/a",
        sessionID: "s2",
        updatedAt: 300,
        message: "already read on backend",
        readAt: 310,
      },
      {
        id: "iss_local_viewed",
        source: "session",
        directory: "/b",
        sessionID: "s3",
        updatedAt: 400,
        message: "viewed locally before ack sync existed",
      },
      {
        id: "iss_local_viewed_acked",
        source: "session",
        directory: "/b",
        sessionID: "s3",
        updatedAt: 450,
        message: "already acked on backend",
        acknowledgedAt: 460,
      },
      {
        id: "iss_local_unseen",
        source: "session",
        directory: "/b",
        sessionID: "s4",
        updatedAt: 500,
        message: "still unseen locally",
      },
    ]

    const listByDomain: Partial<Record<"main", Notification[]>> = {
      main: [
        {
          type: "error",
          issueID: "iss_local_viewed",
          session: "s3",
          directory: "/b",
          time: 400,
          viewed: true,
          error: { name: "UnknownError", data: { message: "viewed locally before ack sync existed" } },
        },
        {
          type: "error",
          issueID: "iss_local_viewed_acked",
          session: "s3",
          directory: "/b",
          time: 450,
          viewed: true,
          error: { name: "UnknownError", data: { message: "already acked on backend" } },
        },
        {
          type: "error",
          issueID: "iss_local_unseen",
          session: "s4",
          directory: "/b",
          time: 500,
          viewed: false,
          error: { name: "UnknownError", data: { message: "still unseen locally" } },
        },
      ],
    }

    const plan = planIssueRestore(issues, listByDomain, () => "main")

    expect(plan.toAppend).toEqual([
      {
        domain: "main",
        notification: {
          type: "error",
          issueID: "iss_new",
          session: "s1",
          directory: "/a",
          time: 200,
          viewed: false,
          error: { name: "UnknownError", data: { message: "brand new error" } },
        },
      },
    ])
    expect(plan.toAcknowledge).toEqual(["iss_local_viewed"])
  })
})
