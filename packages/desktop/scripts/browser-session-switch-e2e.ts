import { strict as assert } from "node:assert"
import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { CdpClient, connectCdp, listTargets } from "./cdp"

const endpoint = Bun.env.OPENCODE_CDP_ENDPOINT ?? "http://127.0.0.1:9222"
const { client, target } = await connectCdp(endpoint)
assert.match(target.url, /^http:\/\/localhost:5199\//, "development renderer only")
const root = await realpath(await mkdtemp("/tmp/browser-session-switch-"))
const directories = [join(root, "first"), join(root, "second")]
for (const directory of directories) await mkdir(directory)
const log = (message: string) => console.log(`[browser-session-switch] ${message}`)
const html = `<!doctype html><title>Browser Session Switch Fixture</title><body style="margin:0;background:#06736b;color:white;font:24px sans-serif;padding:32px"><h1>Persistent browser</h1><button onclick="this.textContent=Number(this.textContent)+1">0</button>`
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: () => new Response(html, { headers: { "Content-Type": "text/html" } }),
})
const sessions: Array<{ id: string; directory: string }> = []
let pageID: string | undefined
let page: CdpClient | undefined
const connection = await client.evaluate<{ url: string; username?: string; password: string }>(
  "window.api.awaitInitialization(() => {})",
)
async function api<T>(directory: string, path: string, method = "GET", body?: unknown): Promise<T> {
  const response = await fetch(connection.url + path, {
    method,
    headers: {
      Authorization: `Basic ${Buffer.from(`${connection.username ?? "opencode"}:${connection.password}`).toString("base64")}`,
      "Content-Type": "application/json",
      "x-opencode-directory": encodeURIComponent(directory),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  assert.ok(response.ok, `${method} ${path}: ${response.status} ${response.ok ? "" : await response.text()}`)
  return response.status === 204 ? (undefined as T) : response.json()
}
const navigation = `/@fs${resolve(import.meta.dir, "../../app/src/utils/notification-click.ts")}`
const navigate = (route: string) =>
  client.evaluate(
    `(() => { void import(${JSON.stringify(navigation)}).then(m => m.handleNotificationClick(${JSON.stringify(route)})); return true; })()`,
  )
async function wait(expression: string, label: string) {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    if (await client.evaluate(expression)) return
    await Bun.sleep(30)
  }
  throw new Error(`Timed out: ${label}`)
}
async function click(selector: string) {
  const point = await client.evaluate<{ x: number; y: number }>(`(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element) throw new Error('Missing click target');
    const rect = element.getBoundingClientRect();
    return {x:rect.x+rect.width/2,y:rect.y+rect.height/2};
  })()`)
  await client.call("Input.dispatchMouseEvent", { type: "mousePressed", ...point, button: "left", clickCount: 1 })
  await client.call("Input.dispatchMouseEvent", { type: "mouseReleased", ...point, button: "left", clickCount: 1 })
}
const route = (session: { id: string; directory: string }) =>
  `/${Buffer.from(session.directory).toString("base64url")}/session/${session.id}`
try {
  for (const [index, directory] of [directories[0], directories[0], directories[1]].entries()) {
    const session = await api<{ id: string }>(directory, "/session", "POST", { title: `Browser switch ${index}` })
    sessions.push({ ...session, directory })
    const marker = `browser-switch-message-${index}`
    await api(directory, `/session/${session.id}/message`, "POST", {
      noReply: true,
      model: { providerID: "opencode", modelID: "big-pickle" },
      parts: [{ type: "text", text: marker }],
    })
    const messages = await api<Array<{ parts: Array<{ text?: string }> }>>(directory, `/session/${session.id}/message`)
    assert.ok(
      messages.some((message) => message.parts.some((part) => part.text === marker)),
      "sidecar received fixture message",
    )
    log(`sidecar message received session=${session.id} marker=${marker}`)
  }
  await navigate(route(sessions[0]))
  await wait(
    `document.querySelector('[data-component="session-page"]')?.dataset.sessionId === '${sessions[0].id}'`,
    "first session",
  )
  await client.evaluate(
    `window.dispatchEvent(new CustomEvent('browser-panel:open-tab', {detail:${JSON.stringify(server.url.href)}}))`,
  )
  await wait(`(async()=>!!(await window.api.browser.getDisplayState()).visiblePageID)()`, "visible browser")
  await Bun.sleep(400)
  pageID = await client.evaluate<string>(
    `document.querySelector('[data-browser-placeholder]').dataset.browserPlaceholder`,
  )
  const fixture = (await listTargets(endpoint)).find((item) => item.title === "Browser Session Switch Fixture")
  assert.ok(fixture)
  page = await CdpClient.connect(fixture.webSocketDebuggerUrl)
  await page.evaluate(`window.__switchMarker = 'preserved'; document.querySelector('button').click()`)
  await client.evaluate(`window.__switchPanel = document.querySelector('#browser-panel'); window.__switchSamples = []; window.__switchSampling = true;
    (async function sample() {
      if (!window.__switchSampling) return;
      const state = await window.api.browser.getDisplayState();
      window.__switchSamples.push({lease:state.lease,pageID:state.visiblePageID,samePanel:window.__switchPanel === document.querySelector('#browser-panel')});
      requestAnimationFrame(sample);
    })()`)
  for (const session of [sessions[1], sessions[2], sessions[0], sessions[2], sessions[1]]) {
    await navigate(route(session))
    await wait(
      `document.querySelector('[data-component="session-page"]')?.dataset.sessionId === '${session.id}'`,
      "session switch",
    )
    await Bun.sleep(200)
    log(`switched session=${session.id} project=${session.directory}`)
  }
  const samples = await client.evaluate<Array<{ lease: number; pageID?: string; samePanel: boolean }>>(
    "window.__switchSampling = false; window.__switchSamples",
  )
  assert.ok(samples.length > 10, "sampled live native state throughout navigation")
  for (const sample of samples) {
    assert.equal(sample.lease, samples[0].lease, "switch must not reacquire display")
    assert.equal(sample.pageID, pageID, "switch must not hide the native page")
    assert.ok(sample.samePanel, "switch must not replace browser chrome")
  }
  assert.ok(
    await page.evaluate(
      `window.__switchMarker === 'preserved' && document.querySelector('button').textContent === '1'`,
    ),
  )
  const geometry = await client.evaluate<boolean>(`(() => {
    const anchor = document.querySelector('[data-browser-dock-anchor]').getBoundingClientRect();
    const dock = document.querySelector('[data-component="browser-dock"]').getBoundingClientRect();
    return ['left','top','width','height'].every(key=>Math.abs(anchor[key]-dock[key])<2);
  })()`)
  assert.ok(geometry, "global browser follows the session dock slot")
  const shot = await client.call<{ data: string }>("Page.captureScreenshot", { format: "png" })
  await Bun.write("/tmp/browser-session-switch.png", Buffer.from(shot.data, "base64"))
  log(
    `PASS samples=${samples.length} lease=${samples[0].lease} unchanged DOM, page state, native visibility and geometry`,
  )
  const preview = await client.evaluate<string>(`window.api.browser.capturePreview(${JSON.stringify(pageID)})`)
  assert.ok(preview?.startsWith("data:image/png;base64,"), "native page supplies live pixels")
  await Bun.write("/tmp/browser-session-switch-page.png", Buffer.from(preview.split(",")[1], "base64"))

  await click('[data-action="browser-maximize"]')
  await wait(`!!document.querySelector('[data-browser-maximized]')`, "maximized browser")
  await wait(
    `(async()=> (await window.api.browser.getDisplayState()).views.some(view=>view.visible && view.bounds.width > innerWidth * .9))()`,
    "maximized native geometry",
  )
  await click('[data-action="browser-restore"]')
  await wait(`!document.querySelector('[data-browser-maximized]')`, "restored browser")
  await click('button[aria-label="Settings"]')
  await wait(
    `(async()=> !!document.querySelector('[role="dialog"]') && !(await window.api.browser.getDisplayState()).visiblePageID)()`,
    "dialog hides native hit region",
  )
  assert.ok(await client.evaluate(`!!document.querySelector('[data-browser-preview]')`), "dialog retains a DOM preview")
  await client.call("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape" })
  await client.call("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape" })
  await wait(
    `(async()=> (await window.api.browser.getDisplayState()).visiblePageID === ${JSON.stringify(pageID)})()`,
    "native page restored after dialog",
  )
  await click('#browser-panel [data-action="right-panel-collapse"]')
  await wait(`(async()=> !(await window.api.browser.getDisplayState()).visiblePageID)()`, "collapse hides browser")
  await click('button[aria-label="Toggle browser"]')
  await wait(
    `(async()=> (await window.api.browser.getDisplayState()).visiblePageID === ${JSON.stringify(pageID)})()`,
    "reopen restores browser",
  )
  await navigate("/")
  await wait(
    `(async()=> !document.querySelector('[data-component="session-page"]') && !(await window.api.browser.getDisplayState()).visiblePageID)()`,
    "home hides browser",
  )
  assert.ok(
    await page.evaluate(
      `window.__switchMarker === 'preserved' && document.querySelector('button').textContent === '1'`,
    ),
  )
  log("PASS maximize, restore, dialog preview, collapse/reopen, home navigation and persistent page state")
} finally {
  await client.evaluate("window.__switchSampling = false").catch(() => {})
  page?.close()
  if (pageID) await client.evaluate(`window.api.browser.close(${JSON.stringify(pageID)})`).catch(() => {})
  await navigate("/").catch(() => {})
  await wait(`!document.querySelector('[data-component="session-page"]')`, "home restored").catch(() => {})
  for (const session of sessions) await api(session.directory, `/session/${session.id}`, "DELETE").catch(() => {})
  client.close()
  server.stop(true)
  await rm(root, { recursive: true, force: true })
}
