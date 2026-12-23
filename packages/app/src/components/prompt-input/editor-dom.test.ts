import { describe, expect, test } from "bun:test"
import {
  createTextFragment,
  getCursorPosition,
  getNodeLength,
  getTextLength,
  isBreakAnchorNode,
  needsBreakAnchor,
  normalizeBreakAnchors,
  serialize,
  setCursorPosition,
} from "./editor-dom"

describe("prompt-input editor dom", () => {
  test("createTextFragment preserves newlines with consecutive br nodes", () => {
    const fragment = createTextFragment("foo\n\nbar")
    const container = document.createElement("div")
    container.appendChild(fragment)

    expect(container.childNodes.length).toBe(4)
    expect(container.childNodes[0]?.textContent).toBe("foo")
    expect((container.childNodes[1] as HTMLElement).tagName).toBe("BR")
    expect((container.childNodes[2] as HTMLElement).tagName).toBe("BR")
    expect(container.childNodes[3]?.textContent).toBe("bar")
  })

  test("createTextFragment keeps trailing newline as terminal break", () => {
    const fragment = createTextFragment("foo\n")
    const container = document.createElement("div")
    container.appendChild(fragment)

    expect(container.childNodes.length).toBe(2)
    expect(container.childNodes[0]?.textContent).toBe("foo")
    expect((container.childNodes[1] as HTMLElement).tagName).toBe("BR")
  })

  test("createTextFragment avoids break-node explosion for large multiline content", () => {
    const content = Array.from({ length: 220 }, () => "line").join("\n")
    const fragment = createTextFragment(content)
    const container = document.createElement("div")
    container.appendChild(fragment)

    expect(container.childNodes.length).toBe(1)
    expect(container.childNodes[0]?.nodeType).toBe(Node.TEXT_NODE)
    expect(container.textContent).toBe(content)
  })

  test("createTextFragment keeps terminal break in large multiline fallback", () => {
    const content = `${Array.from({ length: 220 }, () => "line").join("\n")}\n`
    const fragment = createTextFragment(content)
    const container = document.createElement("div")
    container.appendChild(fragment)

    expect(container.childNodes.length).toBe(2)
    expect(container.childNodes[0]?.textContent).toBe(content.slice(0, -1))
    expect((container.childNodes[1] as HTMLElement).tagName).toBe("BR")
  })

  test("length helpers treat breaks as one char and ignore zero-width chars", () => {
    const container = document.createElement("div")
    container.appendChild(document.createTextNode("ab\u200B"))
    container.appendChild(document.createElement("br"))
    container.appendChild(document.createTextNode("cd"))

    expect(getNodeLength(container.childNodes[0]!)).toBe(2)
    expect(getNodeLength(container.childNodes[1]!)).toBe(1)
    expect(getTextLength(container)).toBe(5)
  })

  test("setCursorPosition and getCursorPosition round-trip with pills and breaks", () => {
    const container = document.createElement("div")
    const pill = document.createElement("span")
    pill.dataset.type = "file"
    pill.textContent = "@file"
    container.appendChild(document.createTextNode("ab"))
    container.appendChild(pill)
    container.appendChild(document.createElement("br"))
    container.appendChild(document.createTextNode("cd"))
    document.body.appendChild(container)

    setCursorPosition(container, 2)
    expect(getCursorPosition(container)).toBe(2)

    setCursorPosition(container, 7)
    expect(getCursorPosition(container)).toBe(7)

    setCursorPosition(container, 8)
    expect(getCursorPosition(container)).toBe(8)

    container.remove()
  })

  test("setCursorPosition and getCursorPosition round-trip across blank lines", () => {
    const container = document.createElement("div")
    container.appendChild(document.createTextNode("a"))
    container.appendChild(document.createElement("br"))
    container.appendChild(document.createElement("br"))
    container.appendChild(document.createTextNode("b"))
    document.body.appendChild(container)

    setCursorPosition(container, 2)
    expect(getCursorPosition(container)).toBe(2)

    setCursorPosition(container, 3)
    expect(getCursorPosition(container)).toBe(3)

    container.remove()
  })

  test("file pills use the full mention for serialization and cursor offsets", () => {
    const container = document.createElement("div")
    const pill = document.createElement("span")
    pill.dataset.type = "file"
    const content = "@docs/reference.md"
    pill.dataset.content = content
    pill.textContent = "@reference.md"
    const tail = document.createTextNode(" end")
    container.append(pill, tail)
    document.body.append(container)

    expect(serialize(container)).toBe(`${content} end`)
    expect(getNodeLength(pill)).toBe(content.length)
    expect(getTextLength(container)).toBe(content.length + 4)
    setCursorPosition(container, content.length + 2)
    expect(window.getSelection()?.getRangeAt(0).startContainer).toBe(tail)
    expect(getCursorPosition(container)).toBe(content.length + 2)

    container.remove()
  })

  test("serialize keeps blank lines as newlines", () => {
    const container = document.createElement("div")
    container.appendChild(document.createTextNode("saffs"))
    container.appendChild(document.createElement("br"))
    container.appendChild(document.createElement("br"))
    container.appendChild(document.createTextNode("```"))
    container.appendChild(document.createElement("br"))
    container.appendChild(document.createTextNode("sadf"))
    container.appendChild(document.createElement("br"))
    container.appendChild(document.createTextNode("```"))

    expect(serialize(container)).toBe("saffs\n\n```\nsadf\n```")
  })

  test("serialize treats the styled IM pill as its visible prompt token", () => {
    const container = document.createElement("div")
    const pill = document.createElement("span")
    pill.dataset.type = "im"
    pill.dataset.content = "@IM"
    pill.textContent = "▣IM"
    container.append(pill)

    expect(serialize(container)).toBe("@IM")
    expect(getTextLength(container)).toBe(3)
  })

  test("serialize treats a skill pill as its visible token and cursor length", () => {
    const container = document.createElement("div")
    const pill = document.createElement("span")
    pill.dataset.type = "skill"
    pill.dataset.content = "/review"
    pill.textContent = "/review"
    container.append(pill)

    expect(serialize(container)).toBe("/review")
    expect(getTextLength(container)).toBe(7)
  })

  test("normalizeBreakAnchors adds ZWSP anchors before line-leading pills and trailing breaks", () => {
    const container = document.createElement("div")
    const pill1 = document.createElement("span")
    pill1.dataset.type = "file"
    pill1.dataset.content = "@a.tex"
    pill1.textContent = "@a.tex"

    const pill2 = document.createElement("span")
    pill2.dataset.type = "file"
    pill2.dataset.content = "@b.tex"
    pill2.textContent = "@b.tex"

    container.append(pill1, document.createElement("br"), pill2, document.createElement("br"))
    normalizeBreakAnchors(container)

    expect(container.childNodes.length).toBe(6)
    expect(isBreakAnchorNode(container.childNodes[2])).toBe(true)
    expect(isBreakAnchorNode(container.childNodes[5])).toBe(true)
    expect(needsBreakAnchor(container.childNodes[1]?.nextSibling)).toBe(false)
    expect(serialize(container)).toBe("@a.tex\n@b.tex\n")

    document.body.append(container)
    setCursorPosition(container, 7)
    expect(window.getSelection()?.getRangeAt(0).startContainer).toBe(container.childNodes[2])
    expect(getCursorPosition(container)).toBe(7)
    container.remove()
  })
})
