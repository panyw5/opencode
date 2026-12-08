import { expect, test } from "bun:test"
import { extractPromptFromParts } from "@/utils/prompt"
import { v2ForkParts } from "./fork-draft"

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
