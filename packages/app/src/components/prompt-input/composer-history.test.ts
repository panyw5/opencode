import { describe, expect, test } from "bun:test"
import type { Prompt } from "@/context/prompt"
import {
  composerHistoryKey,
  createComposerHistory,
  interceptNativeHistory,
  navigateComposerHistory,
} from "./composer-history"

const text = (content: string): Prompt => [{ type: "text", content, start: 0, end: content.length }]
const page = { entries: [text("sent globally")], nextOffset: 1, hasMore: false }

function composer(route: { id?: string; draftID?: string }) {
  let worktree = "left"
  let prompt = text("unsent A")
  const visit = createComposerHistory(() => composerHistoryKey("server", worktree, route))
  return {
    visit,
    move(next: typeof route, dir = worktree) {
      route = next
      worktree = dir
      visit()
    },
    edit(value: string) {
      const next = text(value)
      visit().record(prompt, 0, next, value.length, Date.now())
      prompt = next
    },
    draft(value: string) {
      prompt = text(value)
    },
    prompt: () => prompt,
    navigate: (direction: "up" | "down", load = async () => page, mode: "normal" | "shell" = "normal") =>
      navigateComposerHistory({
        direction,
        mode,
        visit,
        load,
        prompt: () => prompt,
        comments: () => [],
        apply: (entry) => (prompt = entry.prompt),
      }),
  }
}

describe("composer history isolation", () => {
  test("draft-to-draft and back drops undo and redo, then uses the loaded draft as its baseline", () => {
    const input = composer({ draftID: "A" })
    input.edit("changed A")
    expect(input.visit().step("undo")?.prompt).toEqual(text("unsent A"))

    input.move({ draftID: "B" })
    input.draft("loaded B")
    expect(input.visit().step("undo")).toBeUndefined()
    expect(input.visit().step("redo")).toBeUndefined()
    input.edit("changed B")
    expect(input.visit().step("undo")?.prompt).toEqual(text("loaded B"))
    expect(input.visit().step("redo")?.prompt).toEqual(text("changed B"))

    input.move({ draftID: "A" })
    expect(input.visit().step("undo")).toBeUndefined()
    expect(input.visit().step("redo")).toBeUndefined()
  })

  for (const mode of ["normal", "shell"] as const) {
    test(`${mode} history does not restore the draft saved on an earlier visit`, async () => {
      const input = composer({ draftID: "A" })
      expect(await input.navigate("up", undefined, mode)).toBe(true)
      expect(input.prompt()).toEqual(page.entries[0])
      input.move({ draftID: "B" })
      input.draft("unsent B")
      expect(await input.navigate("down", undefined, mode)).toBe(false)
      expect(await input.navigate("up", undefined, mode)).toBe(true)
      expect(await input.navigate("down", undefined, mode)).toBe(true)
      expect(input.prompt()).toEqual(text("unsent B"))
      input.move({ draftID: "A" })
      input.draft("A as persisted now")
      expect(await input.navigate("down", undefined, mode)).toBe(false)
      expect(input.prompt()).toEqual(text("A as persisted now"))
    })
  }

  test("a page requested by A cannot apply or clear a newer load after A → B → A", async () => {
    const input = composer({ id: "A" })
    const old = Promise.withResolvers<typeof page>()
    const fresh = Promise.withResolvers<typeof page>()
    const pending = input.navigate("up", () => old.promise)
    input.move({ id: "B" })
    input.move({ id: "A" })
    input.draft("current A")
    const next = input.navigate("up", () => fresh.promise)
    old.resolve(page)
    expect(await pending).toBe(false)
    expect(input.visit().pages.normal.loading).toBe(true)
    expect(input.visit().pages.normal.entries).toEqual([])
    expect(input.prompt()).toEqual(text("current A"))
    fresh.resolve(page)
    expect(await next).toBe(true)
    expect(await input.navigate("down")).toBe(true)
    expect(input.prompt()).toEqual(text("current A"))
  })

  test("worktree changes and draft promotion start fresh without changing the model", () => {
    const input = composer({ draftID: "A" })
    input.edit("pending first message")
    input.move({ id: "A", draftID: "A" })
    expect(input.visit().step("undo")).toBeUndefined()
    expect(input.prompt()).toEqual(text("pending first message"))
    input.edit("session edit")
    input.move({ id: "A" }, "right")
    expect(input.visit().step("undo")).toBeUndefined()
  })

  test("cancelable native undo cannot fall through to DOM undo on a reused editor", () => {
    const input = composer({ draftID: "A" })
    input.edit("changed A")
    const editor = document.createElement("div")
    editor.addEventListener("beforeinput", (event) => {
      interceptNativeHistory(event, (direction) => {
        const entry = input.visit().step(direction)
        if (entry) input.draft(entry.prompt.map((part) => ("content" in part ? part.content : "")).join(""))
      })
    })
    input.move({ draftID: "B" })
    input.draft("unsent B")
    const undo = () => editor.dispatchEvent(new InputEvent("beforeinput", { inputType: "historyUndo", cancelable: true }))
    expect(undo()).toBe(false)
    expect(input.prompt()).toEqual(text("unsent B"))
    input.edit("changed B")
    expect(undo()).toBe(false)
    expect(input.prompt()).toEqual(text("unsent B"))
  })
})
