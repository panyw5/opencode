import { test, expect } from "../fixtures"
import { sessionNewWorkspaceSelector } from "../selectors"

test("new session workspace picker opens above retained session views", async ({ page, gotoSession }) => {
  await gotoSession()

  const trigger = page.locator(sessionNewWorkspaceSelector)
  await expect(trigger).toBeVisible()
  await expect(trigger).toHaveAttribute("aria-expanded", "false")

  // A real click verifies hit testing: the retained session view host sits
  // above the new-session overlay and must not swallow pointer input.
  await trigger.click()

  await expect(trigger).toHaveAttribute("aria-expanded", "true")
  const content = page.locator('[data-component="select-content"]')
  await expect(content).toBeVisible()
  await expect(content.locator('[data-slot="select-select-item"]').first()).toBeVisible()

  await page.keyboard.press("Escape")
  await expect(trigger).toHaveAttribute("aria-expanded", "false")
})
