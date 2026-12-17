import { test, expect } from "../fixtures"
import { closeDialog, openPalette, withSession } from "../actions"
import { sessionNewButtonSelector } from "../selectors"
import { serverNamePattern } from "../utils"

test("home renders and shows core entrypoints", async ({ page }) => {
  await page.goto("/")
  const nav = page.locator('[data-component="sidebar-nav-desktop"]')

  await expect(nav.locator('[data-action="home-open"]')).toHaveAttribute("aria-current", "page")
  await expect(page.getByRole("button", { name: "Open project" }).first()).toBeVisible()
  await expect(page.getByRole("combobox", { name: "Project path" })).toBeVisible()
  await expect(page.getByRole("heading", { name: "Recent sessions" })).toBeVisible()
  await expect(page.getByRole("heading", { name: "Recent project tasks" })).toBeVisible()
  await expect(page.getByRole("heading", { name: "Upcoming scheduled tasks" })).toBeVisible()
  await expect(nav.getByText("No projects open")).toBeVisible()
  await expect(nav.getByText("Open a project to get started")).toBeVisible()
  await expect(page.getByRole("button", { name: serverNamePattern })).toBeVisible()
})

test("home releases its page and toolbar when switching to sessions and drafts", async ({ page, sdk, gotoSession }) => {
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  const home = page.locator('[data-component="home-shell"]')
  const tab = page.locator('[data-component="home-tab"]:visible')
  const session = page.locator('[data-component="session-page"]')
  const expectSession = async () => {
    await expect(home).toHaveCount(0)
    await expect(page.locator('[data-component="home-titlebar-actions"]')).toHaveCount(0)
    await expect(session).toBeVisible()
    await expect(page.locator("#opencode-titlebar-right > *")).toHaveCount(1)
  }
  await withSession(sdk, "Home navigation", async (item) => {
    await gotoSession(item.id)
    await page.locator('[data-action="home-open"]:visible').click()
    await expect(home).toBeVisible()
    await expect(tab).toHaveAttribute("aria-current", "page")
    await page.locator(`[data-component="session-tab"][data-session-id="${item.id}"]`).click()
    await expectSession()
    await tab.click()
    await expect(home).toBeVisible()
    await page.locator(sessionNewButtonSelector).click()
    await expectSession()
    const draft = page.locator('[data-component="session-tab"][data-draft="true"]')
    await expect(draft).toHaveAttribute("data-active", "true")
    await tab.click()
    await expect(home).toBeVisible()
    await tab.locator('[data-action="home-tab-close"]').click()
    await expectSession()
    await expect(draft).toHaveAttribute("data-active", "true")
    await expect(tab).toHaveCount(0)
    expect(errors).toEqual([])
  })
})

test("fixed rail home button returns from another route", async ({ page }) => {
  await page.goto("/config")
  const home = page.locator('[data-component="sidebar-nav-desktop"] [data-action="home-open"]')

  await expect(home).not.toHaveAttribute("aria-current", "page")
  await home.click()

  await expect(page.locator('[data-component="home-dashboard"]')).toBeVisible()
  await expect(home).toHaveAttribute("aria-current", "page")
})

test("extensions navigation waits for the real config page and opens release installation", async ({ page }) => {
  await page.goto("/config")
  const config = page.locator('[data-component="config-page"]')
  await expect(config).toBeVisible()
  const extensions = config.locator("aside").getByRole("button", { name: "Extensions", exact: false })
  await extensions.click()
  await expect(extensions).toHaveAttribute("aria-current", "page")
  await config.locator('[data-action="extension-install-open"]').click()
  const dialog = page.getByRole("dialog", { name: "Install extension" })
  await expect(dialog).toBeVisible()
  await expect(dialog.locator('[data-field="source-type"]')).toContainText("Release URL")
  await expect(dialog.getByRole("textbox", { name: "Extension release URL" })).toBeVisible()
  await expect(dialog.getByRole("textbox", { name: "SHA-256", exact: false })).toHaveCount(0)
  await closeDialog(page, dialog)

  await page.goto("/config?section=extensions")
  const direct = page.locator('[data-component="config-page"]')
  await expect(direct).toBeVisible()
  await expect(direct.locator("aside").getByRole("button", { name: "Extensions", exact: false })).toHaveAttribute(
    "aria-current",
    "page",
  )
  await expect(direct.locator('[data-action="extension-install-open"]')).toBeVisible()
})

test("server picker dialog opens from home", async ({ page }) => {
  await page.goto("/")

  const trigger = page.getByRole("button", { name: serverNamePattern })
  await expect(trigger).toBeVisible()
  await trigger.click()

  const dialog = page.getByRole("dialog")
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole("textbox").first()).toBeVisible()
})

test("command palette opens from home", async ({ page }) => {
  await page.goto("/")
  await expect(page.getByRole("button", { name: "Open project" }).first()).toBeVisible()

  const dialog = await openPalette(page, "Shift+P")
  await expect(dialog.getByText("Recent sessions", { exact: true })).toBeVisible()
  await expect(dialog.getByText("Open project", { exact: true })).toBeVisible()
  await expect(dialog.getByText("Open settings", { exact: true })).toBeVisible()
  await expect(dialog.getByText("Reload frontend", { exact: true })).toBeVisible()
  await expect(dialog.getByText("Previous session", { exact: true })).toHaveCount(0)
  await expect(dialog.getByText("Next session", { exact: true })).toHaveCount(0)

  await dialog.getByRole("textbox").fill("Connect provider")
  await expect(dialog.getByText("Connect provider", { exact: true })).toBeVisible()

  await closeDialog(page, dialog)
  await expect(dialog).toHaveCount(0)
})

test("command palette can open recent sessions from home", async ({ page }) => {
  await page.goto("/")
  await expect(page.getByRole("button", { name: "Open project" }).first()).toBeVisible()

  const palette = await openPalette(page, "Shift+P")
  await palette.getByText("Recent sessions", { exact: true }).click()

  const dialog = page.getByRole("dialog")
  await expect(dialog.getByRole("textbox").first()).toBeVisible()
  await expect(dialog.getByPlaceholder("Search recent sessions...")).toBeVisible()
})
