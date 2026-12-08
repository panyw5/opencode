import assert from "node:assert/strict"
import { mkdir, writeFile } from "node:fs/promises"

const base = process.env.FORK_TEST_URL ?? "http://127.0.0.1:4196"
const root = process.env.FORK_GRAPH_PERF_ROOT ?? "/private/tmp/opencode-fork-validation"
assert.ok(root.startsWith("/private/tmp/"), "Use an isolated validation root")
const samples: unknown[] = []
for (const shape of ["wide", "deep"] as const) {
  for (const count of [100, 500, 1000]) {
    const directory = `${root}/perf-${shape}-${count}`
    await mkdir(directory, { recursive: true })
    async function api(route: string, body?: unknown) {
      const response = await fetch(`${base}${route}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { "x-opencode-directory": directory, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      assert.ok(response.ok, `${route}: ${response.status}`)
      return response.json()
    }
    const source = await api("/session", { title: `perf ${shape} ${count} root` })
    let parent = source.id
    const begin = performance.now()
    for (let i = 1; i < count; i++) {
      const branch = await api(`/session/${parent}/fork`, { requestID: `perf-${shape}-${count}-${i}-${source.id}` })
      if (shape === "deep") parent = branch.id
    }
    const createMs = performance.now() - begin
    const queryMs = []
    let page: any
    for (let i = 0; i < 7; i++) {
      const start = performance.now()
      page = await api("/session/graph?scope=directory&limit=1000&depth=32")
      queryMs.push(performance.now() - start)
      assert.equal(page.nodes.length, count)
      assert.equal(page.edges.length, count - 1)
    }
    const ordered = queryMs.toSorted((a, b) => a - b)
    const sample = {
      shape,
      count,
      directory,
      source: source.id,
      leaf: parent,
      createMs,
      queryMs,
      medianMs: ordered[3],
      maxMs: ordered.at(-1),
    }
    samples.push(sample)
    console.log(JSON.stringify(sample))
    await writeFile(`${root}/performance.json`, JSON.stringify(samples, null, 2))
  }
}
