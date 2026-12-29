import { completionAt, completionEdit, type Command } from "./latex"
import { mathRegionAt } from "./math"

export type Query = { text: string; caret: number; locale: string }
export type Item = { key: string; label: string; detail?: string }
export type Edit = { start: number; end: number; text: string; stops: Array<{ start: number; end: number }> }
export type Result = { items: Item[]; accept(item: Item): Edit | null }

/**
 * Completes LaTeX commands inside Markdown math (`$...$`, `$$...$$`,
 * `\(...\)`, `\[...\]`). Matching runs on the math source only, so `%` or
 * text outside the formula never affects it; offsets are mapped back.
 */
export function matchLatex(query: Query): Result | null {
  const region = mathRegionAt(query.text, query.caret)
  if (!region) return null
  const source = query.text.slice(region.start, region.end)
  const caret = query.caret - region.start
  const completion = completionAt(source, caret, caret, region.mode === "inline")
  if (!completion) return null
  const zh = query.locale.toLowerCase().startsWith("zh")
  const commands = new Map<string, Command>(completion.matches.map((command) => [command.name, command]))
  return {
    items: completion.matches.map((command) => ({
      key: command.name,
      label: "\\" + command.name,
      detail: zh ? command.zh : command.en,
    })),
    accept(item) {
      const command = commands.get(item.key)
      if (!command) return null
      const edit = completionEdit(source, completion, command)
      if (!edit) return null
      return {
        start: region.start + edit.start,
        end: region.start + edit.end,
        text: edit.text,
        stops: edit.stops.map((stop) => ({ start: stop.start - edit.start, end: stop.end - edit.start })),
      }
    },
  }
}
