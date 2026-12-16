import { connectCdp } from "./cdp"

const { client, target } = await connectCdp()
const created: string[] = []
async function wait(expression: string, message: string) {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    if (await client.evaluate(expression)) return
    await Bun.sleep(50)
  }
  throw Error(message)
}

try {
  if (new URL(target.url).hostname !== "localhost") throw Error("Requires the development renderer")
  const empty = `!document.querySelector('.browser-tab') && window.api.browser.getState().then(s => s.length === 0)`
  if (!(await client.evaluate(empty))) throw Error("Requires an empty browser")
  for (let i = 0; i < 2; i++) {
    const id = await client.evaluate<string>(`(() => {
      window.dispatchEvent(new CustomEvent('browser-panel:open-tab', {detail: ''}))
      return document.querySelector('.browser-tab[aria-pressed=true]').dataset.browserTab
    })()`)
    created.push(id)
  }
  await wait(`window.api.browser.getState().then(s => s.length === 2)`, "Expected two native pages")
  await wait(`document.querySelector('#browser-panel').ariaHidden === 'false'`, "Expected browser to open")
  await client.evaluate(`document.querySelector('.browser-tab[aria-pressed=true]').focus()`)
  for (const id of created.toReversed()) {
    const ready = await client.evaluate(`document.activeElement.closest('#browser-panel') !== null &&
      document.querySelector('.browser-tab[aria-pressed=true]')?.dataset.browserTab === ${JSON.stringify(id)}`)
    if (!ready) throw Error("Expected focus in browser and active test tab")
    for (const type of ["rawKeyDown", "keyUp"]) {
      await client.call("Input.dispatchKeyEvent", {
        type,
        key: "w",
        code: "KeyW",
        modifiers: 4,
        windowsVirtualKeyCode: 87,
      })
    }
    await wait(`!document.querySelector('[data-browser-tab="${id}"]')`, "Expected active tab to close")
  }
  await wait(
    `document.querySelector('#browser-panel').ariaHidden === 'true' && ${empty}`,
    "Expected browser to collapse",
  )
  console.log("PASS consecutive Cmd+W closes both pages and collapses the browser")
} finally {
  for (const id of created) await client.evaluate(`window.api.browser.close(${JSON.stringify(id)})`).catch(() => {})
  client.close()
}
