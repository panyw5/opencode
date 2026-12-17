import type { Page } from "@playwright/test"
import type { Session } from "@opencode-ai/sdk/v2/client"
import { expect, test } from "../fixtures"
import { seedProjects } from "../actions"
import { promptSelector, sessionNewButtonSelector } from "../selectors"
import { sessionPath } from "../utils"
import { mockOpenCodeServer } from "../utils/mock-server"

const DIRECTORY = "/opencode-e2e/cli-permissions"
const SESSION_ID = "ses_cli_permissions"
const TIME = { created: 1700000000000, updated: 1700000000000 }
const CLI_PICKER = '[data-slot="prompt-channels"] [aria-label="CLI"]'

async function mockCliSessions(page: Page, channel?: Session["channel"]) {
  const project = { id: "cli-permissions", worktree: DIRECTORY, vcs: "git", time: TIME, sandboxes: [] }
  const session = {
    id: SESSION_ID,
    projectID: project.id,
    directory: DIRECTORY,
    title: "CLI session",
    version: "dev",
    time: TIME,
  }
  const sessions: (typeof session & Pick<Session, "channel">)[] = channel ? [{ ...session, channel }] : []
  const state = {
    sessions,
    creates: [] as Session["channel"][],
    updates: [] as { mode: string }[],
    probes: [] as string[],
    rejectUpdate: false,
  }
  await mockOpenCodeServer(page, {
    directory: DIRECTORY,
    project,
    provider: { all: [], connected: [], default: {} },
    sessions: state.sessions,
    pageMessages: () => ({ items: [] }),
  })
  await seedProjects(page, { directory: DIRECTORY })
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname
    if (path.includes("/agent-backend/") && path.includes("channel")) state.probes.push(path)
  })
  await page.route(/\/session(?:\/[^/]+\/(?:channel|prompt_async|message))?(\?|$)/, async (route) => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (path === "/session" && request.method() === "POST") {
      const body = request.postDataJSON()
      state.creates.push(body.channel)
      const created = { ...session, id: body.id ?? session.id, channel: body.channel }
      state.sessions.push(created)
      return route.fulfill({ json: created })
    }
    if (path.endsWith("/channel") && request.method() === "PATCH") {
      const body = request.postDataJSON()
      state.updates.push(body)
      if (state.rejectUpdate) return route.fulfill({ status: 400, json: { message: "Update rejected" } })
      const current = state.sessions.find((session) => session.id === path.split("/")[2])
      if (!current?.channel) return route.fulfill({ status: 404, json: {} })
      current.channel = { ...current.channel, mode: body.mode }
      return route.fulfill({ json: true })
    }
    if (request.method() === "POST" && /\/(prompt_async|message)$/.test(path)) return route.fulfill({ status: 204 })
    return route.fallback()
  })
  return state
}

for (const [advisor, label] of [["codex", "Codex"], ["grok", "Grok"], ["droid", "Factory Droid"], ["kiro", "Kiro"]] as const) {
  test(`${advisor} cli uses restricted permissions through first submit and reload`, async ({ page }) => {
    const state = await mockCliSessions(page)
    await page.goto(sessionPath(DIRECTORY))
    await page.locator(CLI_PICKER).click()
    await expect(page.getByRole("option", { name: "Grok · CLI" })).toBeVisible()
    await expect(page.getByRole("option", { name: "Factory Droid · CLI" })).toBeVisible()
    await expect(page.getByRole("option", { name: "Kiro · CLI" })).toBeVisible()
    await expect(page.getByRole("option", { name: "Cline · CLI" })).toHaveCount(0)
    await page.getByRole("option", { name: `${label} · CLI` }).click()
    const badge = page.locator('[data-slot="prompt-channel-badge"]')
    const mode = page.getByRole("button", { name: /^CLI permissions/ })
    await expect(badge).toHaveText(`${label} · CLI`)
    await expect(mode).toHaveText("Restricted")
    await page.locator(promptSelector).first().fill("CLI transport check")
    await page.keyboard.press("Enter")
    await expect.poll(() => state.creates).toEqual([{ kind: "cli", advisor }])
    await expect(page).toHaveURL(/\/session\/ses_/)
    await page.reload()
    await expect(badge).toHaveText(`${label} · CLI`)
    await expect(mode).toHaveText("Restricted")
    expect(state.probes).toEqual([])
  })
}

test("cli draft permissions require confirmation and apply to one session", async ({ page }) => {
  const state = await mockCliSessions(page)
  await page.goto(sessionPath(DIRECTORY))
  const cli = page.locator(CLI_PICKER)
  const mode = page.getByRole("button", { name: /^CLI permissions/ })
  await cli.click()
  await page.getByRole("option", { name: "Claude Code · CLI" }).click()
  await mode.click()
  await expect(page.getByRole("option", { name: "Ask for approval" })).toBeVisible()
  await page.keyboard.press("Escape")
  await cli.click()
  await page.getByRole("option", { name: "Codex · CLI" }).click()
  await mode.click()
  await expect(page.getByRole("option", { name: "Workspace write" })).toBeVisible()
  await expect(page.getByRole("option", { name: "Ask for approval" })).toHaveCount(0)
  await page.getByRole("option", { name: "Full access" }).click()
  const dialog = page.getByRole("dialog")
  await expect(dialog).toContainText("execute arbitrary local commands")
  await dialog.getByRole("button", { name: "Cancel" }).click()
  await expect(mode).toHaveText("Restricted")

  await mode.click()
  await page.getByRole("option", { name: "Vendor default" }).click()
  await expect(dialog).toContainText("local vendor configuration")
  await expect(dialog).toContainText("adds no directory sandbox")
  await dialog.getByRole("button", { name: "Enable permissions" }).click()
  await expect(mode).toHaveText("Vendor default")
  await page.locator(promptSelector).first().fill("CLI permission check")
  await page.keyboard.press("Enter")
  await expect.poll(() => state.creates).toEqual([{ kind: "cli", advisor: "codex", mode: "vendor-default" }])
  await expect(page).toHaveURL(/\/session\/ses_/)
  await expect(mode).toHaveText("Vendor default")
  await page.locator(sessionNewButtonSelector).click()
  await cli.click()
  await page.getByRole("option", { name: "Codex · CLI" }).click()
  await expect(mode).toHaveText("Restricted")
})

test("existing cli session uses the saved mode and preserves it when an update fails", async ({ page }) => {
  const state = await mockCliSessions(page, { kind: "cli", advisor: "codex", mode: "workspace-write" })
  await page.goto(sessionPath(DIRECTORY, SESSION_ID))
  const mode = page.getByRole("button", { name: /^CLI permissions/ })
  await expect(mode).toHaveText("Workspace write")
  state.rejectUpdate = true
  await mode.click()
  await page.getByRole("option", { name: "Full access" }).click()
  const dialog = page.getByRole("dialog")
  await dialog.getByRole("button", { name: "Enable permissions" }).click()
  await expect(page.getByText("Could not update CLI permissions")).toBeVisible()
  expect(state.updates).toEqual([{ mode: "full-access" }])
  await expect(mode).toHaveText("Workspace write")

  state.rejectUpdate = false
  await mode.click()
  await page.getByRole("option", { name: "Restricted" }).click()
  await expect(mode).toHaveText("Restricted")
  expect(state.updates).toEqual([{ mode: "full-access" }, { mode: "restricted" }])
  await page.reload()
  await expect(mode).toHaveText("Restricted")
})
