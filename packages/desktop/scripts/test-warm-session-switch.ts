import { withCdp } from "./cdp"

// Run with two open ordinary session tabs in different projects. No typing,
// submission or history edits. Prefer a long formula session as the active tab.
async function verify() {
  const tabs = () => Array.from(document.querySelectorAll<HTMLElement>('[data-component="session-tab"]'))
  const start = tabs().find((tab) => tab.dataset.active === "true")
  const other = tabs().find((tab) => tab.dataset.directory !== start?.dataset.directory && tab.dataset.sessionId)
  if (!start || !other) throw Error("Open two session tabs from different projects")
  const slot = () => document.querySelector<HTMLElement>('[data-slot="timeline-keepalive-slot"][data-slot-active="true"]')
  const editor = () => document.querySelector('[data-component="prompt-input"]')
  const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
  const visit = async (tab: HTMLElement) => {
    const id = tab.dataset.sessionId!
    const target = tabs().find((item) => item.dataset.sessionId === id)
    if (!target) throw Error("Tab closed during test")
    target.click()
    const until = performance.now() + 8000
    let frames = 0
    while (performance.now() < until) {
      await frame()
      const active = slot()
      const owner = document.querySelector<HTMLElement>('[data-component="session-page"]')?.dataset.sessionId
      if (active && owner && !active.dataset.sessionKey?.endsWith(owner)) throw Error("Stale session frame")
      if (owner === id && active && editor() && active.querySelector('[data-component="session-turn"]')) {
        if (++frames >= 4) return active
      } else frames = 0
    }
    throw Error("Timed out waiting for an ordinary session with a mounted prompt")
  }
  try {
    await visit(other)
    const before = await visit(start)
    const input = editor()
    const attach = document.querySelector('[data-action="prompt-attach"]')
    const formulas = Array.from(before.querySelectorAll(".katex"))
    await visit(other)
    if (before.getAttribute("aria-hidden") !== "true" || before.contains(document.activeElement)) {
      throw Error("Inactive timeline is exposed or retains focus")
    }
    if (editor() !== input || !attach?.isConnected) throw Error("Prompt controls remounted")
    const after = await visit(start)
    if (before !== after || formulas.some((el) => !after.contains(el))) throw Error("Warm content was replaced")
    if (editor() !== input || !attach.isConnected) throw Error("Prompt controls replaced on return")
    return `warm switch passed, preserved ${formulas.length} formula nodes`
  } finally {
    if (slot()?.dataset.sessionKey?.endsWith(start.dataset.sessionId!) !== true) await visit(start)
  }
}

await withCdp(async (client, target) => {
  if (!target.url.startsWith("http://localhost:5199/")) throw Error("Development renderer required")
  console.log(await client.evaluate<string>(`(${verify.toString()})()`))
})
