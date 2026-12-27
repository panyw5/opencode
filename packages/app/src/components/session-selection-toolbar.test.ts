import { expect, test } from "bun:test"
import { createSelectionFrameScheduler, readSessionSelection, selectionClickPoint } from "./session-selection-state"

test("double-clicks check the press position even after pointer drift", () => {
  const start = { clientX: 500, clientY: 40 }
  expect(selectionClickPoint(start, { clientX: 504, clientY: 40 }, true)).toEqual(start)
  expect(selectionClickPoint(start, { clientX: 499, clientY: 40 }, true)).toEqual(start)
})

test("ordinary drags can end in blank space while stationary clicks check the release", () => {
  const start = { clientX: 10, clientY: 40 }
  const end = { clientX: 12, clientY: 40 }
  expect(selectionClickPoint(start, end, false)).toEqual(end)
  expect(selectionClickPoint(start, { clientX: 500, clientY: 40 }, false)).toBeUndefined()
})

function selected(root: HTMLElement, range: Range) {
  return readSessionSelection({ rangeCount: 1, isCollapsed: false, getRangeAt: () => range }, root)
}

test("empty selections do not inspect a range or schedule layout", () => {
  const root = document.createElement("div")
  const selection = {
    rangeCount: 0,
    get isCollapsed(): boolean {
      throw new Error("unnecessary selection read")
    },
  } as Selection
  expect(readSessionSelection(selection, root)).toBeUndefined()
  expect(readSessionSelection(null, root)).toBeUndefined()
  expect(readSessionSelection({ rangeCount: 1, isCollapsed: true } as Selection, root)).toBeUndefined()
})

test("valid selection text and Range are captured once", () => {
  const root = document.createElement("div")
  root.innerHTML = '<div data-component="markdown"><p>selected words</p></div>'
  const range = document.createRange()
  range.selectNodeContents(root.querySelector("p")!)
  let reads = 0
  const text = range.toString.bind(range)
  range.toString = () => {
    reads++
    return text()
  }
  const result = selected(root, range)
  expect(reads).toBe(1)
  expect(result?.length).toBe(14)
  expect(result?.range).not.toBe(range)
  expect(result?.range.toString()).toBe("selected words")
})

test("outside and interactive selections never extract text", () => {
  const root = document.createElement("div")
  root.innerHTML = '<div data-component="markdown"><button>button</button><div contenteditable="true">draft</div></div>'
  const range = document.createRange()
  range.toString = () => {
    throw new Error("unexpected text extraction")
  }
  range.selectNodeContents(document.createElement("p"))
  expect(selected(root, range)).toBeUndefined()
  range.selectNodeContents(root.querySelector("button")!)
  expect(selected(root, range)).toBeUndefined()
  range.selectNodeContents(root.querySelector("[contenteditable]")!)
  expect(selected(root, range)).toBeUndefined()
})

test("selections inside tool calls never trigger the toolbar", () => {
  const root = document.createElement("div")
  root.innerHTML = `
    <div data-component="tool-part-wrapper" data-tool="bash">
      <div class="tool-collapsible">
        <div data-component="bash-output"><pre><code>"Gunveer-Vertex/coding-agent"</code></pre></div>
      </div>
    </div>
    <div data-component="tool-part-wrapper" data-tool="grep">
      <div data-component="tool-output"><div data-component="markdown"><p>match line</p></div></div>
    </div>
    <div class="tool-collapsible">
      <div data-component="markdown"><p>generic tool markdown</p></div>
    </div>
  `
  const range = document.createRange()
  range.toString = () => {
    throw new Error("unexpected text extraction")
  }
  range.selectNodeContents(root.querySelector('[data-component="bash-output"] code')!)
  expect(selected(root, range)).toBeUndefined()
  range.selectNodeContents(root.querySelector('[data-component="tool-output"] p')!)
  expect(selected(root, range)).toBeUndefined()
  range.selectNodeContents(root.querySelector(".tool-collapsible > [data-component='markdown'] p")!)
  expect(selected(root, range)).toBeUndefined()
})

test("whitespace-only content is rejected", () => {
  const root = document.createElement("div")
  root.innerHTML = '<div data-component="markdown">   </div>'
  const range = document.createRange()
  range.selectNodeContents(root.firstElementChild!)
  expect(selected(root, range)).toBeUndefined()
})

test("scroll bursts share one frame and future frames remain schedulable", () => {
  const callbacks = new Map<number, FrameRequestCallback>()
  let nextID = 0
  let updates = 0
  const scheduler = createSelectionFrameScheduler(() => updates++, {
    request: (callback) => {
      const id = nextID++
      callbacks.set(id, callback)
      return id
    },
    cancel: (id) => {
      callbacks.delete(id)
    },
  })
  for (let i = 0; i < 100; i++) scheduler.schedule()
  expect(callbacks.size).toBe(1)
  callbacks.get(0)!(0)
  callbacks.delete(0)
  expect(updates).toBe(1)
  scheduler.schedule()
  expect(callbacks.size).toBe(1)
  scheduler.cancel()
  expect(callbacks.size).toBe(0)
  expect(updates).toBe(1)
  scheduler.schedule()
  callbacks.get(2)!(0)
  expect(updates).toBe(2)
})
