import { describe, expect, test } from "bun:test"
import {
  formatPresentationSize,
  pendingPresentationItems,
  presentationRequestIsCurrent,
  readPresentationGroup,
  readPresentationMetadata,
} from "./presentation-card"

describe("presentation metadata", () => {
  test("reads the nested tool metadata contract", () => {
    expect(
      readPresentationMetadata({
        presentation: {
          artifactID: "artifact-1",
          mime: "image/png",
          filename: "screen.png",
          size: 2048,
          sourcePath: "/tmp/screen.png",
          purpose: "verification",
        },
      }),
    ).toMatchObject({ artifactID: "artifact-1", mime: "image/png", size: 2048, purpose: "verification" })
  })

  test("rejects malformed or unsafe media metadata", () => {
    expect(readPresentationMetadata({ presentation: { artifactID: "x", mime: "text/html" } })).toBeUndefined()
    expect(readPresentationMetadata({ presentation: { mime: "image/png" } })).toBeUndefined()
  })

  test("accepts the completed metadata shape after a pending part", () => {
    expect(readPresentationMetadata(undefined)).toBeUndefined()
    const legacy = readPresentationMetadata({
      presentation: {
        artifactID: "x",
        mime: "image/svg+xml",
        filename: "x.svg",
        sourcePath: "x.svg",
        purpose: "result",
      },
    })
    expect(legacy?.artifactID).toBe("x")
    expect(legacy?.size).toBeUndefined()
  })

  test("formats original file sizes and ignores invalid values", () => {
    expect(formatPresentationSize(0, "en")).toBe("0 B")
    expect(formatPresentationSize(167, "en")).toBe("167 B")
    expect(formatPresentationSize(2900, "en")).toBe("2.8 KB")
    expect(formatPresentationSize(1024 * 1024, "en")).toBe("1 MB")
    expect(formatPresentationSize(undefined, "en")).toBeUndefined()
    expect(formatPresentationSize(-1, "en")).toBeUndefined()
  })

  test("rejects an aborted or stale async response", () => {
    expect(presentationRequestIsCurrent({ aborted: false, requestedArtifactID: "b", currentArtifactID: "a" })).toBe(
      false,
    )
    expect(presentationRequestIsCurrent({ aborted: true, requestedArtifactID: "a", currentArtifactID: "a" })).toBe(
      false,
    )
    expect(presentationRequestIsCurrent({ aborted: false, requestedArtifactID: "b", currentArtifactID: "b" })).toBe(
      true,
    )
  })
})

describe("presentation group metadata", () => {
  const item = (id: string, caption?: string) => ({
    artifactID: id,
    mime: "image/png",
    filename: `${id}.png`,
    sourcePath: `/tmp/${id}.png`,
    purpose: "result" as const,
    ...(caption ? { caption } : {}),
  })

  test("reads presentations in order with per-item captions and the group caption", () => {
    const group = readPresentationGroup({
      presentation: item("a"),
      presentations: [item("b", "second"), item("a", "first")],
      layout: "row",
      caption: "group",
    })
    expect(group?.layout).toBe("row")
    expect(group?.caption).toBe("group")
    expect(group?.items.map((value) => [value.artifactID, value.caption])).toEqual([
      ["b", "second"],
      ["a", "first"],
    ])
  })

  test("treats legacy single metadata as a single card", () => {
    expect(readPresentationGroup({ presentation: item("a") })).toBeUndefined()
    expect(readPresentationGroup({ presentations: [] })).toBeUndefined()
    expect(readPresentationMetadata({ presentation: item("a") })?.artifactID).toBe("a")
  })

  test("drops malformed group items and keeps the valid ones", () => {
    const group = readPresentationGroup({
      presentations: [{ artifactID: "x", mime: "text/html" }, item("ok"), null],
    })
    expect(group?.items.map((value) => value.artifactID)).toEqual(["ok"])
  })

  test("derives pending group entries from the tool input", () => {
    expect(pendingPresentationItems({ filePath: "a.png" })).toBeUndefined()
    expect(pendingPresentationItems({ files: [] })).toBeUndefined()
    expect(
      pendingPresentationItems({ files: [{ filePath: "dir/a.png", caption: "x" }, { filePath: "b.png" }] }),
    ).toEqual([
      { filename: "a.png", caption: "x" },
      { filename: "b.png", caption: undefined },
    ])
  })
})
