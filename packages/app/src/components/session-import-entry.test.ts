import { describe, expect, test } from "bun:test"
import { dict as en } from "../i18n/en"
import { dict as zh } from "../i18n/zh"

describe("session import entry", () => {
  test("all client sizes use one shared channel toolbar without a local import path", async () => {
    const source = await Bun.file(new URL("./prompt-input.tsx", import.meta.url)).text()
    const picker = await Bun.file(new URL("./session-channel-picker.tsx", import.meta.url)).text()
    expect([...source.matchAll(/<ChannelControls\b/g)]).toHaveLength(1)
    expect(source).not.toContain("<ChannelSessionPicker")
    expect([...picker.matchAll(/<ChannelSessionPicker\b/g)]).toHaveLength(1)
    expect(picker).not.toContain("importKiroSession")
    expect(picker).not.toContain("props.local")
    expect(source).not.toContain("prompt-mobile-controls")
  })

  test("the entry and confirmation use import terminology", () => {
    for (const key of ["prompt.channel.sessions", "prompt.channel.sessions.open"] as const) {
      expect(en[key]).toBe("Import session")
      expect(zh[key]).toBe("导入会话")
    }
  })
})
