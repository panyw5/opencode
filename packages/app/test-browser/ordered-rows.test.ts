import { describe, expect, test } from "bun:test"
import { createRoot, createSignal } from "solid-js"
import { OrderedRows } from "../src/pages/session/timeline/ordered-rows"

const order = (parent: Element) => [...parent.children].map((node) => (node as HTMLElement).dataset.key ?? "edge")

describe("OrderedRows", () => {
  test("keeps row nodes stable and edges fixed across key changes", () => {
    const created: string[] = []
    const { host, setKeys, dispose } = createRoot((dispose) => {
      const [keys, setKeys] = createSignal(["5", "6", "7"])
      const host = OrderedRows({
        keys,
        children: (key) => {
          created.push(key)
          const node = document.createElement("div")
          node.dataset.key = key
          return node
        },
      }) as HTMLElement
      return { host, setKeys, dispose }
    })
    expect(host.style.display).toBe("contents")
    expect(order(host)).toEqual(["edge", "5", "6", "7", "edge"])
    const six = host.children[2]
    setKeys(["3", "4", "5", "6"])
    expect(order(host)).toEqual(["edge", "3", "4", "5", "6", "edge"])
    expect(host.children[4]).toBe(six)
    expect(created).toEqual(["5", "6", "7", "3", "4"])
    dispose()
  })
})
