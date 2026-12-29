import { describe, expect, test } from "bun:test"
import { COMMANDS, completionAt, completionEdit } from "../src/latex"
import { mathRegionAt } from "../src/math"
import { matchLatex } from "../src/provider"

const raw = String.raw
const end = (value: string) => completionAt(value, value.length, value.length)

describe("TexFlow completion (ported)", () => {
  test("replaces the whole command and enters the first argument", () => {
    const current = end("x+\\fr")!
    expect(current.matches[0]!.name).toBe("frac")
    expect(completionEdit("x+\\fr", current, current.matches[0]!)).toEqual({
      start: 2,
      end: 5,
      text: "\\frac{}{}",
      caret: 8,
      selectionEnd: 8,
      stops: [
        { start: 8, end: 8 },
        { start: 10, end: 10 },
      ],
      exit: 11,
    })
    const existing = "\\frca{a}{b}"
    const partial = completionAt(existing, 3, 3)!
    expect(completionEdit(existing, partial, partial.matches[0]!)?.text).toBe("\\frac")
    expect(end("% \\fr")).toBeNull()
    expect(end("\\\\fr")).toBeNull()
    expect(end("\\sq")!.matches[0]!.name).toBe("sqrt")
  })

  test("fuzzy matching prefers exact and prefix matches", () => {
    expect(completionAt("x+\\cal", 6, 6, true)!.matches[0]!.name).toBe("mathcal")
    expect(end("\\mcl")!.matches[0]!.name).toBe("mathcal")
    expect(end("\\frac")!.matches[0]!.name).toBe("frac")
    expect(end("\\c")!.matches.some((command) => command.name === "mathcal")).toBe(false)
    expect(end("\\begin")!.matches[0]!.name.startsWith("begin{")).toBe(true)
    expect(end("\\begin{mtr")!.matches[0]!.name).toBe("begin{matrix}")
  })

  test("environments expand to full templates; inline math hides equation", () => {
    const text = "x+\\bm"
    const next = completionAt(text, text.length, text.length, true)!
    expect(next.matches[0]!.name).toBe("begin{bmatrix}")
    expect(completionEdit(text, next, next.matches[0]!)?.text).toBe("\\begin{bmatrix}\n  {}\\\\\n  {}\n\\end{bmatrix}")
    const inline = completionAt("\\equ", 4, 4, true)!.matches
    expect(inline[0]!.name).toBe("equiv")
    expect(inline.some((command) => command.name === "begin{equation}")).toBe(false)
  })

  test("sized delimiters insert pairs and reuse typed brackets", () => {
    for (const [text, position, name, expected] of [
      [raw`\bigg`, 5, "bigg(", raw`\bigg(\bigg)`],
      [raw`\bigg[]`, 6, "bigg[", raw`\bigg[\bigg]`],
      [raw`\left\lang`, 10, raw`left\langle`, raw`\left\langle \right\rangle`],
    ] as const) {
      const next = completionAt(text, position, position)!
      const command = next.matches.find((item) => item.name === name)!
      const change = completionEdit(text, next, command)!
      expect(change.text + text.slice(change.end)).toBe(expected)
    }
  })

  test("every template leaves arguments empty with matching stops", () => {
    for (const command of COMMANDS) {
      const text = "\\" + command.name
      const change = completionEdit(text, { start: 0, end: text.length }, command)!
      expect(change.text).toBe(command.template.replace(/«[^»]*»/g, ""))
      expect(change.stops.length).toBe([...command.template.matchAll(/«[^»]*»/g)].length)
    }
  })
})

describe("mathRegionAt", () => {
  test("detects inline and display delimiters", () => {
    expect(mathRegionAt("see $x", 6)?.mode).toBe("inline")
    expect(mathRegionAt("see $$x", 7)?.mode).toBe("display")
    expect(mathRegionAt("see \\(x", 7)?.mode).toBe("inline")
    expect(mathRegionAt("see \\[x", 7)?.mode).toBe("display")
    expect(mathRegionAt("$a$ text", 6)).toBeUndefined()
    expect(mathRegionAt("plain \\fr", 9)).toBeUndefined()
  })

  test("reports the closing delimiter offset", () => {
    const text = "a $\\fr$ b"
    expect(mathRegionAt(text, 6)).toEqual({ start: 3, end: 6, mode: "inline" })
    expect(mathRegionAt("$$x\\fr$$", 6)).toEqual({ start: 2, end: 6, mode: "display" })
  })

  test("ignores escaped dollars and code", () => {
    expect(mathRegionAt("cost \\$5 \\fr", 12)).toBeUndefined()
    expect(mathRegionAt("`$x` \\fr", 8)).toBeUndefined()
    // An unmatched backtick is literal, so the dollar still opens math.
    expect(mathRegionAt("`$\\fr", 5)?.mode).toBe("inline")
    expect(mathRegionAt("```\n$x\n```\n$\\fr", 15)?.mode).toBe("inline")
  })
})

describe("matchLatex", () => {
  test("only matches inside math and maps offsets back", () => {
    expect(matchLatex({ text: "50% \\fr", caret: 7, locale: "en" })).toBeNull()
    const text = "50% of $x+\\fr$ ok"
    const caret = text.indexOf("$ ok")
    const result = matchLatex({ text, caret, locale: "zh" })!
    expect(result.items[0]).toEqual({ key: "frac", label: "\\frac", detail: "分式" })
    const edit = result.accept(result.items[0]!)!
    expect(text.slice(0, edit.start) + edit.text + text.slice(edit.end)).toBe("50% of $x+\\frac{}{}$ ok")
    expect(edit.stops).toEqual([
      { start: 6, end: 6 },
      { start: 8, end: 8 },
    ])
  })

  test("uses English descriptions outside zh locales", () => {
    const result = matchLatex({ text: "$\\alp", caret: 5, locale: "en" })!
    expect(result.items[0]).toEqual({ key: "alpha", label: "\\alpha", detail: "Greek letter α" })
  })
})
