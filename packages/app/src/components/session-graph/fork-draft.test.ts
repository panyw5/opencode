import { expect, test } from "bun:test"
import { extractPromptFromParts } from "@/utils/prompt"
import { forkDraftKey, isBeforeFirstMessageFork, legacyForkDraftKey, v2ForkParts } from "./fork-draft"

test("V2 before-user drafts preserve inline files, agents and exact image bytes in the target directory", () => {
  const text = "Check @src/main.ts with @reviewer"
  const image = "data:image/png;base64,AAEC"
  const parts = v2ForkParts({
    id: "v2_user",
    text,
    files: [
      {
        uri: "file:///target/src/main.ts?start=2&end=4",
        mime: "text/plain",
        name: "main.ts",
        source: { text: "@src/main.ts", start: 6, end: 18 },
      },
      { uri: image, mime: "image/png", name: "draft.png" },
    ],
    agents: [{ name: "reviewer", source: { text: "@reviewer", start: 24, end: 33 } }],
  })
  const draft = extractPromptFromParts(parts, { directory: "/target" })
  expect(draft).toContainEqual({
    type: "file",
    content: "@src/main.ts",
    path: "src/main.ts",
    start: 6,
    end: 18,
    selection: { startLine: 2, endLine: 4, startChar: 0, endChar: 0 },
  })
  expect(draft.find((part) => part.type === "agent")).toMatchObject({ name: "reviewer", content: "@reviewer" })
  expect(draft.find((part) => part.type === "image")).toMatchObject({
    filename: "draft.png",
    mime: "image/png",
    dataUrl: image,
  })
  expect(parts.filter((part) => part.type === "file").map((part) => part.url)).toEqual([
    "file:///target/src/main.ts?start=2&end=4",
    image,
  ])
})

test("forkDraftKey stays stable across sidecar port restarts", () => {
  const keyA = forkDraftKey("default", "/Users/test/project", "ses_123")
  const keyB = forkDraftKey("default", "/Users/test/project", "ses_123")
  const legacyPort1 = legacyForkDraftKey("http://127.0.0.1:41001", "default", "/Users/test/project", "ses_123")
  const legacyPort2 = legacyForkDraftKey("http://127.0.0.1:41002", "default", "/Users/test/project", "ses_123")

  expect(keyA).toBe(keyB)
  expect(keyA).not.toContain("41001")
  expect(legacyPort1).not.toBe(legacyPort2)
  expect(keyA).not.toBe(legacyPort1)
})

test("isBeforeFirstMessageFork detects 0-message before-user forks only", () => {
  expect(
    isBeforeFirstMessageFork({
      id: "edge_1",
      source: "ses_src",
      target: "ses_dst",
      type: "fork",
      anchor: { kind: "message", store: "legacy", messageID: "msg_1", side: "before" },
      resolvedAnchor: {
        store: "legacy",
        cutoffID: null,
        count: 0,
        digest: "abc",
        precision: "exact-local",
        time: 1,
      },
    }),
  ).toBe(true)

  expect(
    isBeforeFirstMessageFork({
      id: "edge_2",
      source: "ses_src",
      target: "ses_dst",
      type: "fork",
      anchor: { kind: "message", store: "legacy", messageID: "msg_2", side: "before" },
      resolvedAnchor: {
        store: "legacy",
        cutoffID: "msg_1",
        count: 2,
        digest: "abc",
        precision: "exact-local",
        time: 1,
      },
    }),
  ).toBe(false)

  expect(
    isBeforeFirstMessageFork({
      id: "edge_3",
      source: "ses_src",
      target: "ses_dst",
      type: "fork",
      anchor: { kind: "message", store: "legacy", messageID: "msg_1", side: "after" },
      resolvedAnchor: {
        store: "legacy",
        cutoffID: "msg_1",
        count: 0,
        digest: "abc",
        precision: "exact-local",
        time: 1,
      },
    }),
  ).toBe(false)

  expect(
    isBeforeFirstMessageFork({
      id: "edge_4",
      source: "ses_src",
      target: "ses_dst",
      type: "fork",
      anchor: { kind: "end", basis: "local-snapshot" },
      resolvedAnchor: {
        store: "legacy",
        cutoffID: null,
        count: 0,
        digest: "abc",
        precision: "exact-local",
        time: 1,
      },
    }),
  ).toBe(false)
})
