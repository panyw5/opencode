import { seedProjects } from "../actions"
import { expect, test } from "../fixtures"
import { sessionPath } from "../utils"
import { mockOpenCodeServer } from "../utils/mock-server"
import { fixture } from "./session-timeline.fixture"

test("views external consultation startup, approval and the resulting child session", async ({ page }) => {
  page.setDefaultTimeout(10_000)
  const sessionID = fixture.sourceID
  const childID = fixture.targetID
  const [user, assistant] = fixture.messages[sessionID]
  const messageID = assistant.info.id
  const callID = "call_kiro_check"
  const requestID = "per_kiro_directory"
  const directory = "/mock/outside-workspace"
  const prompt = "synthetic prompt"
  const parentPath = sessionPath(fixture.directory, sessionID)
  let phase: "starting" | "approval" | "ready" = "starting"
  let importCalls = 0
  const statusLogs: string[] = []
  page.on("console", (message) => {
    if (message.text().startsWith("[external-consult]")) statusLogs.push(message.text())
  })

  await mockOpenCodeServer(page, {
    ...fixture,
    sessions: fixture.sessions.map((session) =>
      session.id === childID ? { ...session, parentID: sessionID } : session,
    ),
    pageMessages: (id) => ({
      items:
        id === sessionID
          ? [
              user,
              {
                info: { ...assistant.info, finish: undefined, time: { created: 1700010001000 } },
                parts: [
                  {
                    id: "prt_kiro_check",
                    type: "tool",
                    tool: "kiro_consult",
                    sessionID,
                    messageID,
                    callID,
                    state:
                      phase === "starting"
                        ? { status: "pending", input: { prompt }, raw: "" }
                        : {
                            status: "running",
                            input: { prompt },
                            metadata: phase === "ready" ? { externalSessionID: childID } : {},
                            time: { start: 1700010001000 },
                          },
                  },
                ],
              },
            ]
          : [],
    }),
  })
  const request = {
    id: requestID,
    sessionID,
    permission: "external_directory",
    patterns: [`${directory}/*`],
    always: [],
    metadata: { parentDir: directory },
    tool: { messageID, callID },
  }
  await page.route(/\/permission(?:\?|$)/, (route) => route.fulfill({ json: phase === "approval" ? [request] : [] }))
  await page.route(/\/session\/[^/]+\/external-session(?:\?|$)/, (route) => {
    importCalls++
    return route.abort()
  })
  await seedProjects(page, { directory: fixture.directory })
  await page.goto(parentPath, { waitUntil: "domcontentloaded" })

  const eye = page.locator('[data-action="external-consult-view"]')
  const status = page.locator('[data-component="external-consult-status"]')
  const group = page.getByRole("button", { name: /^Agent is Kiro consult/ })
  const openTool = async () => {
    if ((await group.getAttribute("aria-expanded")) === "false") await group.click()
    await expect(eye).toBeEnabled()
  }
  await openTool()
  await expect(eye).toHaveAccessibleName("View consultation status")
  const cdp = await page.context().newCDPSession(page)
  const { nodes } = await cdp.send("Accessibility.getFullAXTree")
  expect(nodes.some((node) => !node.ignored && node.name?.value === "View consultation status")).toBe(true)
  await cdp.detach()
  await eye.press("Enter")
  await expect(eye).toHaveAttribute("aria-expanded", "true")
  await expect(status.getByRole("status")).toContainText("OpenCode is preparing the consultation")
  await eye.press("Space")
  await expect(status).toHaveCount(0)

  phase = "approval"
  await page.reload({ waitUntil: "domcontentloaded" })
  await openTool()
  await eye.click()
  await expect(status.getByRole("status")).toContainText("Waiting for approval to access an external directory")
  await expect(status.locator("code")).toHaveText(directory)
  const dock = page.locator('[data-component="dock-prompt"][data-kind="permission"]').filter({
    has: page.locator(`[data-permission-request-id="${requestID}"]`),
  })
  const toggle = dock.locator('[data-slot="question-collapse"]')
  if ((await dock.getAttribute("data-collapsed")) === "false") await toggle.click()
  await expect(dock).toHaveAttribute("data-collapsed", "true")
  await status.getByRole("button", { name: "Go to approval panel" }).click()
  await expect(dock).toHaveAttribute("data-collapsed", "false")
  await expect(toggle).toBeFocused()
  await expect(page).toHaveURL(new RegExp(`${sessionID}$`))

  phase = "ready"
  await page.reload({ waitUntil: "domcontentloaded" })
  await openTool()
  await expect(eye).toHaveAccessibleName("View session")
  await eye.click()
  await expect(page).toHaveURL(new RegExp(`${childID}$`))
  expect(importCalls).toBe(0)
  expect(statusLogs.some((line) => line.includes(`request=${requestID} visible=true`))).toBe(true)
  expect(statusLogs.join("\n")).not.toContain(prompt)
})
