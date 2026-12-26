import { describe, expect, test } from "bun:test"
import { placeOrderedChildren } from "./ordered-rows"

const make = (keys: string[]) =>
  keys.map((key) => {
    const node = document.createElement("div")
    node.dataset.key = key
    return node
  })
const order = (parent: Element) => [...parent.children].map((node) => (node as HTMLElement).dataset.key)

describe("placeOrderedChildren", () => {
  test("prepending and trimming never detach surviving rows", () => {
    const parent = document.createElement("div")
    const nodes = make(["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"])
    placeOrderedChildren(parent, nodes.slice(7))
    expect(placeOrderedChildren(parent, nodes.slice(0, 9))).toEqual({ inserted: 7, moved: 0, removed: 1 })
    expect(order(parent)).toEqual(["a", "b", "c", "d", "e", "f", "g", "h", "i"])
    expect(placeOrderedChildren(parent, nodes.slice(2, 5))).toEqual({ inserted: 0, moved: 0, removed: 6 })
    expect(order(parent)).toEqual(["c", "d", "e"])
  })

  test("reorders when keys change order", () => {
    const parent = document.createElement("div")
    const [a, b, c] = make(["a", "b", "c"])
    placeOrderedChildren(parent, [a, b, c])
    expect(placeOrderedChildren(parent, [c, a, b]).moved).toBe(1)
    expect(order(parent)).toEqual(["c", "a", "b"])
  })
})
