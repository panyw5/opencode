// Run with an isolated HOME/XDG environment. This uses the real HTTP API
// handler and bootstrap path without starting a listener or Electron.
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import path from "node:path"

const home = process.env.OPENCODE_TEST_HOME
if (!home || home !== process.env.HOME) throw new Error("Set isolated HOME and OPENCODE_TEST_HOME")
for (const name of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"]) {
  const directory = process.env[name]
  if (!directory || !path.resolve(directory).startsWith(path.resolve(home) + path.sep)) {
    throw new Error(`Set ${name} to a directory under the isolated HOME`)
  }
}
const { Server } = await import("../src/server/server")
const root = await mkdtemp(path.join(home, "config-fixtures-"))
const app = Server.Default().app
const health = await app.request("/global/health")
if (!health.ok) throw new Error(`health: HTTP ${health.status}`)
await health.arrayBuffer()

async function sample(dir: string, label: string) {
  const start = performance.now()
  const response = await app.request(`/config?${new URLSearchParams({ directory: dir })}`)
  await response.arrayBuffer()
  console.log("SAMPLE", label, response.status, (performance.now() - start).toFixed(3))
  if (!response.ok) throw new Error(`${label}: HTTP ${response.status}`)
}

for (const name of ["one", "two", "three", "parallel"]) {
  const directory = path.join(root, name)
  await mkdir(directory)
  await writeFile(path.join(directory, "opencode.json"), JSON.stringify({ autoupdate: false }))
  if (name === "parallel") {
    await Promise.all([1, 2, 3].map((i) => sample(directory, `parallel-${i}`)))
    continue
  }
  for (const phase of ["cold", "warm-1", "warm-2"]) await sample(directory, `${name}-${phase}`)
}
process.exit(0)
