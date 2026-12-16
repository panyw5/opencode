import { expect, test } from "bun:test"
import { iconNames } from "./types"

test("Kiro resolves to the official artwork in the provider sprite", async () => {
  expect(iconNames).toContain("kiro")

  const [source, sprite] = await Promise.all([
    Bun.file(new URL("../../assets/icons/provider/kiro.svg", import.meta.url)).text(),
    Bun.file(new URL("./sprite.svg", import.meta.url)).text(),
  ])
  const artwork = sprite.match(/<symbol\b[^>]*\bid="kiro"[^>]*>([\s\S]*?)<\/symbol>/)
  expect(artwork).not.toBeNull()
  expect(artwork?.[1]).toContain('fill="#9046FF"')
  expect(Array.from(artwork?.[1].matchAll(/\bd="([^"]+)"/g) ?? [], (match) => match[1])).toEqual(
    Array.from(source.matchAll(/\bd="([^"]+)"/g), (match) => match[1]),
  )
})
