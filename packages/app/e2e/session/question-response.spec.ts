import { once } from "node:events"
import { createServer, type ServerResponse } from "node:http"
import type { QuestionRequest } from "@opencode-ai/sdk/v2/client"
import { expect, test } from "../fixtures"
import { mockOpenCodeServer } from "../utils/mock-server"
import { serverPort, sessionPath } from "../utils"

test("question updates and failed replies preserve the draft, then HTTP alone settles reply and dismiss", async ({
  page,
}) => {
  const directory = "/tmp/opencode-e2e-question-response"
  const project = { id: "question-response", worktree: directory, time: { created: 1 } }
  const session = {
    id: "ses_question_response",
    projectID: project.id,
    directory,
    title: "Question response",
    version: "test",
    time: { created: 1, updated: 1 },
  }
  const first: QuestionRequest = {
    id: "que_1",
    sessionID: session.id,
    questions: [
      { question: "First question", header: "First", options: [{ label: "Option A", description: "A" }], multiple: true },
    ],
  }
  const next: QuestionRequest = {
    id: "que_2",
    sessionID: session.id,
    questions: [{ ...first.questions[0]!, question: "Next question" }],
  }
  let pending = [first]
  const answers: unknown[] = []
  let rejects = 0
  let releaseFailure!: () => void
  const failure = new Promise<void>((resolve) => {
    releaseFailure = resolve
  })
  const streams = new Set<ServerResponse>()
  const events = createServer((_request, response) => {
    response.writeHead(200, { "access-control-allow-origin": "*", "content-type": "text/event-stream" })
    response.write(`data: ${JSON.stringify({ payload: { type: "server.connected", properties: {} } })}\n\n`)
    streams.add(response)
    response.on("close", () => streams.delete(response))
  })
  events.listen(0, "127.0.0.1")
  await once(events, "listening")
  try {
    const address = events.address()
    if (!address || typeof address === "string") throw new Error("Missing question event server address")
    const backend = (path: string) => (url: URL) => url.port === serverPort && url.pathname === path
    await mockOpenCodeServer(page, {
      directory,
      project,
      sessions: [session],
      provider: { all: [], default: {}, connected: [] },
      pageMessages: () => ({ items: [] }),
    })
    await page.route(backend("/global/event"), (route) =>
      route.continue({ url: `http://127.0.0.1:${address.port}/global/event` }),
    )
    await page.route(backend("/global/health"), (route) => route.fulfill({ json: { healthy: true, version: "test" } }))
    await page.route(backend("/question"), (route) => route.fulfill({ json: pending }))
    await page.route(backend(`/question/${first.id}/reply`), async (route) => {
      answers.push(route.request().postDataJSON().answers)
      if (answers.length === 1) {
        await failure
        return route.fulfill({ status: 500, json: { message: "Failed to send question reply" } })
      }
      pending = [next]
      return route.fulfill({ json: true })
    })
    await page.route(backend(`/question/${next.id}/reject`), (route) => {
      rejects++
      pending = []
      return route.fulfill({ status: 404, json: { _tag: "QuestionNotFoundError", requestID: next.id } })
    })
    await page.addInitScript((directory) => {
      localStorage.setItem(
        "opencode.global.dat:server",
        JSON.stringify({
          projects: { local: [{ worktree: directory, expanded: true }] },
          lastProject: { local: directory },
        }),
      )
    }, directory)
    await page.goto(sessionPath(directory, session.id))
    await expect.poll(() => streams.size).toBe(1)

    const question = page.locator('[data-slot="question-text"]')
    const footer = page.locator('[data-slot="question-footer-actions"]')
    const input = page.locator('[data-slot="question-custom-input"]')
    const chooseCustom = () => page.getByText("Type your own answer", { exact: true }).click()
    const submit = footer.getByRole("button", { name: "Submit" })
    await expect(question).toHaveText("First question")
    await page.getByText("Option A", { exact: true }).click()
    await chooseCustom()
    await input.fill("Keep this draft")
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jw1sAAAAASUVORK5CYII="
    await input.evaluate((element, png) => {
      const clipboardData = new DataTransfer()
      const bytes = Uint8Array.from(atob(png), (character) => character.charCodeAt(0))
      clipboardData.items.add(new File([bytes], "draft.png", { type: "image/png" }))
      element.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }))
    }, png)
    await expect(page.getByAltText("draft.png")).toBeVisible()

    const updated = { ...first, questions: [{ ...first.questions[0]!, question: "Updated question" }] }
    pending = [updated]
    for (const stream of streams) {
      const event = { directory, payload: { type: "question.updated", properties: updated } }
      stream.write(`data: ${JSON.stringify(event)}\n\n`)
    }
    await expect(question).toHaveText("Updated question")
    await expect(input).toHaveValue("Keep this draft")
    await expect(page.getByAltText("draft.png")).toBeVisible()
    await submit.click()
    await expect.poll(() => answers.length).toBe(1)
    await expect(question).toHaveCount(0)
    releaseFailure()

    await expect(question).toHaveText("Updated question")
    await expect(page.getByText("Keep this draft", { exact: true })).toBeVisible()
    await submit.click()
    await expect(question).toHaveText("Next question")
    const expected = [[
      "Option A",
      "Keep this draft",
      { type: "image", mime: "image/png", url: `data:image/png;base64,${png}`, filename: "draft.png" },
    ]]
    expect(answers).toEqual([expected, expected])
    await footer.getByRole("button", { name: "Dismiss" }).click()
    await expect.poll(() => rejects).toBe(1)
    await expect(question).toHaveCount(0)
  } finally {
    releaseFailure()
    for (const stream of streams) stream.destroy()
    await new Promise<void>((resolve) => events.close(() => resolve()))
  }
})
