import type { SessionFork } from "@opencode-ai/sdk/v2/client"
import { test, expect } from "../fixtures"
import { cleanupSession, seedProjects, waitSessionGraphEntry } from "../actions"
import { sessionPath } from "../utils"

for (const code of ["ACP_ACTIVATION_BUSY", "ACP_RELEASE_UNCONFIRMED"])
  test(`${code} remains visible after reload and retries only the existing operation`, async ({ page, sdk }) => {
    // Response fixtures exercise the UI contract without starting an ACP adapter.
    const source = (
      await sdk.session.create({
        title: `activation source ${crypto.randomUUID()}`,
        channel: { kind: "acp", advisor: "codex", acpSessionID: `fixture-source-${crypto.randomUUID()}` },
      })
    ).data!
    const target = (
      await sdk.session.create({
        title: `activation target ${crypto.randomUUID()}`,
        channel: { kind: "acp", advisor: "codex", acpSessionID: `fixture-target-${crypto.randomUUID()}` },
      })
    ).data!
    const forkID = `fork_${crypto.randomUUID()}`
    const creates: Record<string, unknown>[] = []
    const retries: string[] = []
    const prompts: string[] = []
    let ready = false
    const operation = (): SessionFork => ({
      id: forkID,
      requestID: String(creates[0]?.requestID ?? "fixture-not-submitted"),
      requestScope: "scope_sha256:fixture",
      requestHash: "fixture",
      sourceSessionID: source.id,
      targetSessionID: target.id,
      source: { projectID: source.projectID, directory: source.directory },
      target: { projectID: target.projectID, directory: target.directory },
      sourceKind: "acp",
      targetBackend: { backend: "acp", advisor: "codex" },
      strategy: "acp-native",
      origin: "fork",
      requestedAnchor: { kind: "end", basis: "agent-tail" },
      resolvedAnchor: {
        store: "remote",
        cutoffID: "fixture-tail",
        count: 0,
        digest: "fixture",
        precision: "agent-tail",
        time: 1,
      },
      status: ready ? "ready" : "failed",
      phase: ready ? "ready" : "remote-created",
      attempt: ready ? 2 : 1,
      revision: ready ? 2 : 1,
      timeCreated: 1,
      timeUpdated: ready ? 2 : 1,
      remoteSessionID: target.channel!.acpSessionID,
      remoteOutcome: "known",
      error: ready ? undefined : { code, message: "Fixture refused activation before input", retryable: true },
    })
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname
      if (request.method() === "POST" && /\/(message|prompt_async)$/.test(path)) prompts.push(path)
    })
    await page.route(
      (url) => url.pathname === `/session/${source.id}/fork-preview`,
      (route) => route.fulfill({ json: { snapshot: "fixture-preview", omissions: [] } }),
    )
    await page.route(
      (url) => url.pathname === `/session/${source.id}/fork`,
      (route) => {
        creates.push(route.request().postDataJSON())
        return route.fulfill({
          status: 409,
          json: { _tag: "SessionForkError", code, message: operation().error!.message, forkID },
        })
      },
    )
    await page.route(
      (url) => url.pathname === `/session/fork/${forkID}`,
      (route) => route.fulfill({ json: operation() }),
    )
    await page.route(
      (url) => url.pathname === `/session/fork/${forkID}/retry`,
      (route) => {
        retries.push(new URL(route.request().url()).pathname)
        ready = true
        return route.fulfill({ json: operation() })
      },
    )
    const openForm = async () => {
      await waitSessionGraphEntry(page, source.id)
      await page.getByRole("button", { name: "Current branch family", exact: true }).click()
      await page.getByRole("button", { name: "Create independent branch", exact: true }).click()
      return page.getByRole("dialog", { name: "Create independent branch", exact: true })
    }
    try {
      await seedProjects(page, { directory: source.directory })
      await page.goto(sessionPath(source.directory, source.id))
      let form = await openForm()
      await form.getByRole("combobox", { name: "Fork strategy", exact: true }).selectOption("acp-native")
      await form.getByRole("combobox", { name: "Fork point", exact: true }).selectOption("end:agent-tail")
      await form.getByRole("button", { name: "Preview and validate snapshot", exact: true }).click()
      await expect(form.getByText(/Snapshot validated/)).toBeVisible()
      await form.getByRole("button", { name: "Create independent branch", exact: true }).click()
      await expect(form.getByRole("alert")).toContainText(code)
      await expect(form.getByRole("button", { name: "Retry recoverable operation", exact: true })).toBeEnabled()
      expect(retries).toHaveLength(0)
      await page.reload()
      form = await openForm()
      await expect(form.getByText(new RegExp(code))).toBeVisible()
      await expect(form.getByRole("combobox", { name: "Fork strategy", exact: true })).toBeDisabled()
      await expect(form.getByRole("button", { name: "Retry same request", exact: true })).toBeDisabled()
      await expect(form.getByText(/Remote outcome unknown/)).toHaveCount(0)
      await expect(form.getByRole("button", { name: /OpenCode reference context/ })).toHaveCount(0)
      await form.getByRole("button", { name: "Retry recoverable operation", exact: true }).click()
      await expect(page).toHaveURL(new RegExp(`/session/${target.id}$`))
      expect(retries).toEqual([`/session/fork/${forkID}/retry`])
      expect(creates).toHaveLength(1)
      expect(creates[0]).toMatchObject({ strategy: "acp-native", anchor: { kind: "end", basis: "agent-tail" } })
      expect(prompts).toEqual([])
      expect((await sdk.session.get({ sessionID: target.id })).data?.channel?.acpSessionID).not.toBe(
        source.channel!.acpSessionID,
      )
      console.info(
        `[fork-activation-ui] code=${code} creates=${creates.length} retries=${retries.length} prompts=${prompts.length}`,
      )
    } finally {
      await cleanupSession({ sdk, sessionID: target.id })
      await cleanupSession({ sdk, sessionID: source.id })
    }
  })
