import { expect } from "../fixtures"
import { permissionRequest, test } from "./permission-recovery.fixture"

test.beforeEach(async ({ page, permissionMock }) => {
  await page.getByRole("button", { name: "Message options" }).click()
  const options = page.getByRole("dialog")
  const toggle = options.getByRole("button", { name: /auto-accept.*permissions/i })
  await expect(toggle).toHaveAttribute("aria-pressed", "false")
  const before = permissionMock.snapshots.length
  await toggle.click()
  await expect(toggle).toHaveAttribute("aria-pressed", "true")
  await page.keyboard.press("Escape")
  await expect(options).toBeHidden()
  await expect.poll(() => permissionMock.snapshots.length).toBeGreaterThan(before)
})

test("recovers a snapshot-only external directory request after a manual reply without SSE", async ({
  page,
  permissionMock,
}) => {
  const write = { ...permissionRequest("per_consult_write", "external_consult_write"), always: [] }
  const directory = permissionRequest("per_external_directory", "external_directory")
  permissionMock.continueWith(write.id, directory)
  permissionMock.request(write, { asked: true })

  const dock = page.locator('[data-slot="permission-footer-actions"]')
  const allowOnce = dock.getByRole("button", { name: "Allow once" })
  await expect(allowOnce).toBeEnabled()
  await expect(dock.getByRole("button", { name: "Allow always" })).toBeDisabled()
  expect(permissionMock.attempts).toEqual([])

  const [reply] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === "POST" && new URL(response.url()).pathname.endsWith(`/permissions/${write.id}`),
    ),
    allowOnce.click(),
  ])
  expect(reply.status()).toBe(200)
  const manual = { id: write.id, sessionID: write.sessionID, reply: "once", status: 200 }
  await expect.poll(() => permissionMock.attempts.at(0)).toEqual(manual)
  await expect
    .poll(() => permissionMock.snapshots, { message: "snapshot requested after manual HTTP success" })
    .toContainEqual([directory.id])
  await expect
    .poll(() => permissionMock.attempts)
    .toEqual([manual, { id: directory.id, sessionID: directory.sessionID, reply: "once", status: 200 }])
  await expect(dock).toBeHidden()
})

test("SSE reconnect discovers a missed request and retains mandatory manual approval", async ({ page, permissionMock }) => {
  const request = { ...permissionRequest("per_reconnect", "external_consult_write"), always: [] }
  const before = permissionMock.connections()
  permissionMock.disconnect()
  permissionMock.request(request)
  await expect.poll(permissionMock.connections).toBeGreaterThan(before)
  const dock = page.locator('[data-slot="permission-footer-actions"]')
  await expect(dock.getByRole("button", { name: "Deny" })).toBeEnabled()
  expect(permissionMock.attempts).toEqual([])
  await dock.getByRole("button", { name: "Deny" }).click()
  await expect(dock).toBeHidden()
  expect(permissionMock.attempts.map(item => item.reply)).toEqual(["reject"])
})

for (const signal of ["focus", "online", "visibilitychange"] as const) {
  test(`recovers a snapshot-only request on ${signal}`, async ({ page, permissionMock }) => {
    const request = permissionRequest(`per_${signal}`, "external_directory")
    permissionMock.request(request)

    await page.evaluate((signal) => {
      if (signal === "visibilitychange") {
        if (document.visibilityState !== "visible") throw new Error("Expected a visible test page")
        document.dispatchEvent(new Event(signal))
        return
      }
      window.dispatchEvent(new Event(signal))
    }, signal)

    await expect.poll(() => permissionMock.snapshots).toContainEqual([request.id])
    await expect
      .poll(() => permissionMock.attempts)
      .toEqual([{ id: request.id, sessionID: request.sessionID, reply: "once", status: 200 }])
  })
}

test("a failed manual denial stays manual across snapshot recovery", async ({ page, permissionMock }) => {
  const request = permissionRequest("per_manual_denial", "external_directory")
  permissionMock.request(request, { asked: true, failOnce: true })
  const deny = page.locator('[data-slot="permission-footer-actions"]').getByRole("button", { name: "Deny" })
  await expect.poll(() => permissionMock.attempts.length).toBe(1)
  await expect(deny).toBeEnabled()
  permissionMock.request(request, { failOnce: true })
  await deny.click()
  await expect.poll(() => permissionMock.attempts[1]?.status).toBe(500)
  const count = permissionMock.snapshots.length
  await page.evaluate(() => window.dispatchEvent(new Event("online")))
  await expect.poll(() => permissionMock.snapshots.length).toBeGreaterThan(count)
  await expect(deny).toBeEnabled()
  await deny.click()
  await expect(deny).toBeHidden()
  expect(permissionMock.attempts.map(item => item.reply)).toEqual(["once", "reject", "reject"])
})

test("lets the user reject a failed automatic approval and auto-approves the next request", async ({
  page,
  permissionMock,
}) => {
  const failed = permissionRequest("per_failed_auto", "external_directory")
  const next = permissionRequest("per_next_auto", "external_directory")
  permissionMock.continueWith(failed.id, next)
  permissionMock.request(failed, { asked: true, failOnce: true })
  const failedAttempt = { id: failed.id, sessionID: failed.sessionID, reply: "once", status: 500 }
  await expect.poll(() => permissionMock.attempts.at(0)).toEqual(failedAttempt)

  const dock = page.locator('[data-slot="permission-footer-actions"]')
  const deny = dock.getByRole("button", { name: "Deny" })
  await expect(deny).toBeEnabled()
  expect(permissionMock.attempts).toEqual([failedAttempt])
  await deny.click()
  await expect
    .poll(() => permissionMock.attempts)
    .toEqual([
      failedAttempt,
      { id: failed.id, sessionID: failed.sessionID, reply: "reject", status: 200 },
      { id: next.id, sessionID: next.sessionID, reply: "once", status: 200 },
    ])
  await expect(dock).toBeHidden()
})
