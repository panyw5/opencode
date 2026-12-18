import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { withCdp } from "./cdp"
import { testProviderConfig } from "../../opencode/test/lib/test-provider"

const log = (step: string) => console.log(`[vcs-diff-guards] ${step}`)
const directory = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-vcs-guards-"))
let modelCalls = 0
const model = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    if (new URL(request.url).pathname === "/slow") {
      await Bun.sleep(10_000)
      return Response.json([], { headers: { "Access-Control-Allow-Origin": "*" } })
    }
    const body = (await request.json()) as { messages?: { role: string }[]; tools?: { function?: { name?: string } }[] }
    modelCalls++
    const tool = body.tools?.find((tool) => tool.function?.name === "bash")
    const call = tool && !body.messages?.some((message) => message.role === "tool")
    log(`local model request=${modelCalls} tool=${call ? "bash" : "none"}`)
    const chunk = (delta: unknown, finish: string | null = null) =>
      `data: ${JSON.stringify({ id: "guard", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
    const content = call
      ? chunk({
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: "guard_bash",
              type: "function",
              function: {
                name: "bash",
                arguments: JSON.stringify({
                  command: "echo VCS_GUARD_PERMISSION_OK",
                  description: "Verify permission replies remain responsive",
                }),
              },
            },
          ],
        }) + chunk({}, "tool_calls")
      : chunk({ role: "assistant", content: "VCS_GUARD_SIDECAR_OK" }) + chunk({}, "stop")
    return new Response(content + "data: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } })
  },
})

for (const args of [
  ["init"],
  ["config", "user.name", "VCS Guard Test"],
  ["config", "user.email", "vcs-guard@example.invalid"],
  ["commit", "--allow-empty", "--no-gpg-sign", "-m", "fixture"],
]) {
  const result = Bun.spawnSync(["git", "-C", directory, ...args])
  assert.equal(result.exitCode, 0, result.stderr.toString())
}
await fs.writeFile(path.join(directory, "notes.txt"), "guard ordinary text\n")
await fs.writeFile(path.join(directory, "movie.mp4"), Buffer.alloc(6_000_000, 65))
await fs.writeFile(path.join(directory, "large.txt"), Buffer.alloc(6_000_000, 65))
await fs.writeFile(path.join(directory, "unknown.data"), Buffer.from([65, 0, 66]))
await fs.writeFile(
  path.join(directory, "opencode.json"),
  JSON.stringify({
    ...testProviderConfig(`${model.url}v1`),
    model: "test/test-model",
    permission: { bash: "ask" },
  }),
)

try {
  await withCdp(async (cdp, target) => {
    const port = Number(process.env.OPENCODE_RENDERER_PORT) || 5199
    assert.equal(new URL(target.url).origin, `http://localhost:${port}`, "Run only against the development Electron renderer")
    const result = await cdp.evaluate<{
      files: number
      durationMs: number
      permission: boolean
      reply: boolean
    }>(`(async () => {
      const directory = ${JSON.stringify(directory.replaceAll("\\", "/"))};
      const server = await window.api.awaitInitialization(() => {});
      const request = async (route, init = {}) => {
        const url = new URL(route, server.url);
        url.searchParams.set("directory", directory);
        const response = await fetch(url, { ...init, signal: AbortSignal.timeout(25000), headers: { "Content-Type": "application/json", Authorization: "Basic " + btoa(server.username + ":" + server.password) } });
        if (!response.ok) throw new Error(route + " status=" + response.status + " " + await response.text());
        return response.status === 204 ? undefined : response.json();
      };
      const startedAt = Date.now();
      const results = await Promise.all(Array.from({ length: 8 }, () => request("/vcs/diff?mode=git")));
      const durationMs = Date.now() - startedAt;
      const files = results[0];
      if (!files.find(file => file.file === "notes.txt")?.patch?.includes("+guard ordinary text")) throw new Error("Ordinary text patch missing");
      for (const name of ["movie.mp4", "large.txt", "unknown.data"]) {
        const file = files.find(file => file.file === name);
        if (!file || file.additions || file.deletions) throw new Error("Skipped file metadata missing: " + name);
      }
      const session = await request("/session", { method: "POST", body: JSON.stringify({ title: "VCS diff guard sidecar verification" }) });
      await request("/session/" + session.id + "/prompt_async", { method: "POST", body: JSON.stringify({ model: { providerID: "test", modelID: "test-model" }, parts: [{ type: "text", text: "Run echo VCS_GUARD_PERMISSION_OK, then confirm this test." }] }) });
      let permission = false;
      let reply = false;
      const deadline = Date.now() + 25000;
      while (Date.now() < deadline) {
        const requests = await request("/permission");
        for (const pending of requests.filter(item => item.sessionID === session.id)) {
          await request("/permission/" + pending.id + "/reply", { method: "POST", body: JSON.stringify({ reply: "once" }) });
          permission = true;
        }
        const messages = await request("/session/" + session.id + "/message");
        reply = messages.some(message => message.parts?.some(part => part.type === "text" && part.text?.includes("VCS_GUARD_SIDECAR_OK")));
        if (reply) break;
        await new Promise(resolve => setTimeout(resolve, 200));
      }
      if (!reply) throw new Error("Sidecar did not receive local model reply");
      window.__vcsGuardSession = { directory, id: session.id };
      const module = await import(${JSON.stringify("/@fs/" + path.resolve(import.meta.dirname, "../../app/src/pages/session/review-data-service.ts").replaceAll("\\", "/"))});
      const signals = [];
      const service = module.createReviewDataService({ directory: () => directory, enabled: () => true, visible: () => true, fetch: (_mode, signal) => { signals.push(signal); return fetch(${JSON.stringify(`${model.url}slow`)}, { signal }).then(response => response.json()); } });
      service.ensure("git"); service.reset(); service.ensure("git"); service.dispose();
      if (signals.length !== 2 || signals.some(signal => !signal.aborted)) throw new Error("Renderer requests were not aborted");
      return { files: files.length, durationMs, permission, reply };
    })()`)
    assert(result.permission, "The real sidecar permission request was not exercised")
    assert(result.durationMs < 10_000, "Diff requests took too long")
    log(
      `CDP verified files=${result.files} concurrentDiffMs=${result.durationMs} permission=${result.permission} reply=${result.reply}`,
    )
  }, process.env.OPENCODE_CDP_ENDPOINT)
  log(`PASS localModelCalls=${modelCalls} fixture=${directory}`)
} finally {
  model.stop(true)
}
