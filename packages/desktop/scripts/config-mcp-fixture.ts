import assert from "node:assert/strict"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { parse } from "jsonc-parser"
import type { CdpClient } from "./cdp"
import { formatArgv } from "../../app/src/pages/config-persistence"

// Only the desktop platform's filesystem adapter is replaced. Use the real app
// entry, Solid router, config page, SDK, and authenticated source backend.
export async function prepareMcpRenderer(root: string, app: string, workspace: string) {
  const config = join(root, "vite.fixture.mjs")
  const entry = join(app, "src/entry.tsx")
  // Model an already-open project in this disposable renderer profile.
  const server = { list: [], projects: { local: [{ worktree: workspace, expanded: true }] }, lastProject: {} }
  await writeFile(
    config,
    `
import plugins from ${JSON.stringify(join(app, "vite.js"))}
export default {
  envDir: ${JSON.stringify(root)},
  build: { target: "esnext" },
  plugins: [{
    name: "config-mcp-fixture-platform",
    enforce: "pre",
    transform(source, id) {
      if (id !== ${JSON.stringify(entry)}) return
      const anchor = 'const platform: Platform = {'
      if (!source.includes(anchor)) throw new Error("Fixture platform injection point moved")
      return source.replace(anchor, ${JSON.stringify(`localStorage.setItem("opencode.global.dat:server", ${JSON.stringify(JSON.stringify(server))})\n`)} + anchor + '\\n  ...window.configMcpFixtureFiles,') +
        '\\nwindow.configMcpFixtureNavigate = handleNotificationClick;'
    },
  }, ...plugins],
}
`,
  )
  return config
}

const scopes = ["project", "global"] as const
const actions = ["create", "edit", "delete"] as const
export const mcpSteps = scopes.flatMap((scope) => actions.map((action) => ({ scope, action })))

export async function exerciseMcpPage(fixture: {
  run: <T>(expression: string) => Promise<T>
  wait: <T>(label: string, check: () => T | undefined | false | Promise<T | undefined | false>) => Promise<T>
  client: CdpClient
  request: (path: string) => Promise<Record<string, { status?: string }>>
  workspace: string
  globalRoot: string
  configPath: string
  globalPath: string
  route: string
  mcpFixture: string
  log: (message: string) => void
  verify: (turn: number, tool?: string) => Promise<void>
}) {
  const { run, wait, client, request, workspace, globalRoot, configPath, globalPath, route, mcpFixture, log, verify } =
    fixture
  const configRoute = `${route.split("/session/")[0]}/config?section=mcp`
  const trigger = '[data-config-create="mcp"]:not(:disabled)'
  const menu = '[data-config-create-menu="mcp"]'
  const nameInput = 'input[placeholder="my-mcp-server"]'
  const commandInput = 'input[placeholder="npx -y @modelcontextprotocol/server-filesystem /path"]'
  const editor = "[data-mcp-target-directory]"
  const activeSave = '[data-config-save-state="active"]:not(:disabled)'
  const saved = '[data-config-save-state="disabled"]'
  const q = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`
  const fill = (selector: string, value: string) =>
    run(`(() => {
    const input = ${q(selector)}
    if (!input) throw new Error("Fixture input missing: " + ${JSON.stringify(selector)})
    input.value = ${JSON.stringify(value)}
    input.dispatchEvent(new Event("input", { bubbles: true }))
    input.dispatchEvent(new Event("change", { bubbles: true }))
  })()`)
  const click = async (element: string) => {
    const point = await run<{ x: number; y: number }>(`(() => {
      const el = ${element}
      if (!el || el.disabled) throw new Error("Fixture button missing or disabled: " + ${JSON.stringify(element)})
      el.scrollIntoView({ block: "nearest" })
      const { x, y, width, height } = el.getBoundingClientRect()
      return { x: x + width / 2, y: y + height / 2 }
    })()`)
    await client.call("Input.dispatchMouseEvent", { type: "mouseMoved", ...point })
    await client.call("Input.dispatchMouseEvent", { type: "mousePressed", ...point, button: "left", clickCount: 1 })
    await client.call("Input.dispatchMouseEvent", { type: "mouseReleased", ...point, button: "left", clickCount: 1 })
  }
  const activate = (element: string) =>
    run(`(() => {
    const el = (${element})
    if (!el || el.disabled) throw new Error("Fixture control missing or disabled: " + ${JSON.stringify(element)})
    el.click()
  })()`)
  const checkEditor = (scope: string) =>
    wait(`${scope} editor target`, () =>
      run<boolean>(
        `${q(editor)}?.getAttribute("data-mcp-target-directory") === ${JSON.stringify(scope === "project" ? workspace : "")}`,
      ),
    )
  const openPage = async () => {
    await run(`window.configMcpFixtureNavigate(${JSON.stringify(configRoute)})`)
    await wait("actual MCP config page", () =>
      run<boolean>(`location.pathname + location.search === ${JSON.stringify(configRoute)} && !!${q(trigger)}`),
    )
  }
  const checkSession = async (turn: number, tool?: string) => {
    if (turn > 0) await run(`window.configMcpFixtureNavigate(${JSON.stringify(route)})`)
    await wait("original session editor", () =>
      run<boolean>(
        `location.pathname === ${JSON.stringify(route)} && !!${q('[data-component="prompt-input"][contenteditable="true"]')}`,
      ),
    )
    await verify(turn, tool)
  }
  const row = (name: string) =>
    `[...document.querySelectorAll('div[role="button"] .truncate')].find(el => el.textContent.trim() === ${JSON.stringify(name)})?.closest('div[role="button"]')`
  await checkSession(0)
  for (const [index, { scope, action }] of mcpSteps.entries()) {
    const name = `qa_${scope}`
    const path = scope === "project" ? configPath : globalPath
    const other = Bun.file(scope === "project" ? globalPath : configPath)
    const beforeOther = await other.text()
    const before = parse(await Bun.file(path).text())
    const argv = [process.execPath, mcpFixture, action === "create" ? "original" : "edited"]
    await openPage()
    log(`${scope} MCP ${action}: operating config page`)
    if (action === "create") {
      await click(q(trigger))
      const title = scope === "project" ? workspace : globalRoot
      const item = `${menu} [role="menuitem"]:has([title=${JSON.stringify(title)}])`
      await wait(`${scope} scope menu item`, () => run<boolean>(`!!${q(item)}`))
      await run(`Promise.all(${q(menu)}.getAnimations().map(animation => animation.finished))`)
      await click(q(item))
      await wait("MCP name input", () => run<boolean>(`!!${q(nameInput)}`))
      await checkEditor(scope)
      await fill(nameInput, name)
      const codeMode = q('[data-slot="mcp-codemode-setting"] input[role="switch"]')
      assert.equal(await run(`${codeMode}.checked`), true)
      await activate(codeMode)
      assert.equal(await run(`${codeMode}.checked`), false)
    } else {
      await wait(`${name} existing MCP row`, () => run<boolean>(`!!(${row(name)})`))
      await activate(row(name))
      await checkEditor(scope)
      assert.equal(await run(`${q(commandInput)}?.value`), formatArgv(before.mcp[name].command))
    }

    if (action === "delete") {
      await activate(
        '[...document.querySelectorAll("button")].find(el => ["Delete", "删除"].includes(el.textContent.trim()))',
      )
      await wait(`${scope} MCP editor dismissed and row removed`, () =>
        run<boolean>(`!${q(editor)} && !(${row(name)})`),
      )
    } else {
      await fill(commandInput, formatArgv(argv))
      await activate(q(activeSave))
      await wait(`${scope} ${action} finished in MCP editor`, () =>
        run<boolean>(`!${q(nameInput)} && !!${q(saved)} && ${q(saved)}.textContent.trim() !== "..."`),
      )
      await checkEditor(scope)
      assert.equal(await run(`${q(commandInput)}?.value`), formatArgv(argv))
    }
    const after = parse(await Bun.file(path).text())
    const { mcp: oldMcp = {}, ...oldFields } = before
    const { mcp: newMcp = {}, ...newFields } = after
    const expected = { ...oldMcp }
    if (action === "delete") delete expected[name]
    else expected[name] = { type: "local", command: argv, codemode: false }
    assert.deepEqual(newMcp, expected, `${scope} ${action}: on-disk MCP config`)
    assert.deepEqual(newFields, oldFields, `${scope} ${action}: unrelated config changed`)
    assert.equal(await other.text(), beforeOther, `${scope} ${action} wrote to the wrong scope`)
    const mcp = await request("/mcp")
    assert.equal(mcp[name]?.status, action === "delete" ? undefined : "connected", `${scope} ${action}: MCP status`)
    await checkSession(index + 1, action === "delete" ? undefined : `${name}_${argv[2]}`)
    log(`PASS ${scope} MCP ${action}: correct file, model tool list and original PTY`)
  }
}
export async function prepareMcpIpc(root: string, workspace: string, configRoot: string, files: string[]) {
  const preload = join(root, "config-mcp-fixture-preload.cjs")
  await writeFile(
    preload,
    `
const { contextBridge, ipcRenderer } = require("electron")
contextBridge.exposeInMainWorld("configMcpFixtureFiles", {
  getConfigWorkspace: () => ipcRenderer.invoke("config-mcp-fixture:workspace"),
  listConfigFiles: (dir) => ipcRenderer.invoke("config-mcp-fixture:list", dir),
  readLocalFile: (path) => ipcRenderer.invoke("config-mcp-fixture:read", path),
  writeLocalFile: (path, text) => ipcRenderer.invoke("config-mcp-fixture:write", path, text),
})
`,
  )
  return {
    preload,
    handlers: `
const { readFile, writeFile, realpath, lstat } = require("node:fs/promises")
const allowed = ${JSON.stringify(files)}
const project = ${JSON.stringify(workspace)}
const on = (name, handler) => ipcMain.handle("config-mcp-fixture:" + name, (event, ...args) => {
  if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame ||
      new URL(event.senderFrame.url).origin !== origin) throw new Error("Unexpected fixture sender")
  return handler(...args)
})
const ownedFile = async (path) => {
  if (!allowed.includes(path) || await realpath(path) !== path || !(await lstat(path)).isFile()) {
    throw new Error("Not an owned fixture config file")
  }
  return path
}
on("workspace", () => ({ configRoot: ${JSON.stringify(configRoot)}, agents: [], plugins: [] }))
on("list", (dir) => {
  if (dir != null && dir !== project) throw new Error("Not an owned fixture project")
  return allowed.slice(0, dir ? 2 : 1).map((path, index) => ({
    id: "fixture-" + index, label: "opencode.json", path, exists: true,
    scope: index ? "project" : "global", kind: "config",
  }))
})
on("read", async (path) => readFile(await ownedFile(path), "utf8"))
on("write", async (path, text) => {
  if (typeof text !== "string" || Buffer.byteLength(text) > 65536) throw new Error("Invalid fixture config text")
  await writeFile(await ownedFile(path), text, "utf8")
})
`,
  }
}
