import assert from "node:assert/strict"
import path from "node:path"
import { openSync, closeSync } from "node:fs"

// A short terminal entry point keeps each command and its exit code auditable.
const repo = path.resolve(import.meta.dirname, "../../..")
const root = process.env.FORK_TEST_ROOT ?? "/private/tmp/opencode-fork-v5-check"
assert.ok(root.startsWith("/private/tmp/"), "Use an isolated test root")
const mode = process.argv[2] ?? "checks"
type Check = { name: string; cwd: string; args: string[]; env?: Record<string, string> }
const backend = [
  "session/graph",
  "sync/graph-scope",
  "storage/session-fork-migration",
  "server/httpapi-session-graph",
  "server/httpapi-sync",
  "server/workspace-routing",
  "session/fork",
  "session/fork-acp",
  "session/lineage",
  "session/code-mode-state",
  "session/instruction-state",
  "session/messages-pagination",
  "session/input",
  "sync/index",
  "v2/session-message-updater",
  "server/httpapi-workspace",
  "server/httpapi-workspace-routing",
  "agent-backend/acp-client",
  "session/channel",
  "session/external",
  "sync/lineage-reconciliation",
  "sync/checkpoint-process",
  "control-plane/workspace",
  "storage/db-hardening",
  "bus/bus-effect",
  "server/httpapi-proxy-body",
].map((name) => `test/${name}.test.ts`)
const focused = [
  "context/global-sync/session-list-snapshot",
  "context/global-sync/event-reducer",
  "context/session-graph-cache",
  "components/session-graph/fork-draft",
  "components/session-graph/model",
  "components/session-graph/scope",
  "i18n/parity",
].map((name) => `src/${name}.test.ts`)
const ui = [
  "session-graph",
  "session-graph-review",
  "session-graph-workspace",
  "session-fork-revocation",
  "session-fork-activation",
].map((name) => `e2e/session/${name}.spec.ts`)
const browserEnv = {
  FORK_REVIEW_CONTROL: "http://127.0.0.1:4599",
  PLAYWRIGHT_BASE_URL: "http://127.0.0.1:4479",
  PLAYWRIGHT_SERVER_PORT: "4199",
  PLAYWRIGHT_WORKERS: "1",
}
const liveEnv = { FORK_TEST_ROOT: root, FORK_TEST_URL: "http://127.0.0.1:4192", FORK_REPAIR_ROOT: root }
const live = [
  { name: "codex-1", args: ["script/validate-fork-live.ts", "codex"] },
  { name: "codex-2", args: ["script/validate-fork-live.ts", "codex"] },
  { name: "concurrent-1", args: ["script/validate-fork-activation.ts"] },
  { name: "concurrent-2", args: ["script/validate-fork-activation.ts"] },
  { name: "claude", args: ["script/validate-fork-live.ts", "claude"] },
  { name: "native", args: ["script/validate-fork-live.ts", "native"] },
  { name: "native-seed", args: ["script/validate-fork-live.ts", "native", "context-seed"] },
]
const commands: Record<string, Check[]> = {
  checks: [
    { name: "backend", cwd: "opencode", args: ["test", "--timeout", "40000", ...backend] },
    { name: "app-focused", cwd: "app", args: ["test", "--preload", "./happydom.ts", ...focused] },
    {
      name: "journal",
      cwd: "app",
      args: ["test", "--conditions=browser", "--preload", "./happydom.ts", "./test-browser/fork-journal.test.ts"],
    },
    ...["opencode", "app", "sdk/js", "desktop"].map((cwd) => ({
      name: `types-${cwd.replaceAll("/", "-")}`,
      cwd,
      args: ["run", "typecheck"],
    })),
  ],
  build: [
    { name: "build", cwd: "desktop", args: ["run", "predev"], env: { SKIP_REMOTE_WEB: "1" } },
    {
      name: "build-web",
      cwd: "app",
      args: [
        "-e",
        `import {build} from "vite"; await build({build:{outDir:${JSON.stringify(`${root}/web`)}},define:{"import.meta.env.DEV":"true"}})`,
      ],
      env: { VITE_OPENCODE_SERVER_HOST: "127.0.0.1", VITE_OPENCODE_SERVER_PORT: "4192" },
    },
  ],
  ui: [
    {
      name: "e2e",
      cwd: "app",
      args: ["x", "playwright", "test", ...ui, "--output=/tmp/fork-v5-e2e", "--reporter=line"],
      env: browserEnv,
    },
    {
      name: "activation-repeat",
      cwd: "app",
      args: [
        "x",
        "playwright",
        "test",
        "e2e/session/session-fork-activation.spec.ts",
        "--repeat-each=3",
        "--workers=2",
        "--output=/tmp/fork-v5-activation-repeat",
        "--reporter=line",
      ],
      env: browserEnv,
    },
    {
      name: "revocation-repeat",
      cwd: "app",
      args: [
        "x",
        "playwright",
        "test",
        "e2e/session/session-fork-revocation.spec.ts",
        "--repeat-each=3",
        "--output=/tmp/fork-v5-revocation-repeat",
        "--reporter=line",
      ],
      env: browserEnv,
    },
    { name: "app-all", cwd: "app", args: ["test", "--preload", "./happydom.ts", "./src"] },
    { name: "e2e-types", cwd: "app", args: ["x", "tsc", "--noEmit", "-p", "e2e/tsconfig.json"] },
  ],
  live: live.map((check) => ({
    ...check,
    cwd: "opencode",
    env: { ...liveEnv, FORK_TEST_REPORT: `${root}/live-${check.name}.json` },
  })),
  resume: live.map((check) => ({
    ...check,
    name: `restart-${check.name}`,
    cwd: "opencode",
    args: [...check.args, "--resume"],
    env: { ...liveEnv, FORK_TEST_REPORT: `${root}/live-${check.name}.json` },
  })),
  integration: [
    { name: "sync", cwd: "opencode", args: ["run", "--conditions=browser", "script/validate-fork-sync.ts"] },
    {
      name: "import",
      cwd: "opencode",
      args: ["run", "--conditions=browser", "script/validate-fork-import.ts"],
      env: liveEnv,
    },
    { name: "attachment", cwd: "opencode", args: ["script/validate-fork-attachment.ts"], env: liveEnv },
    {
      name: "consult",
      cwd: "opencode",
      args: ["test", "test/session/fork-live-consult.test.ts"],
      env: { ...liveEnv, FORK_LIVE_CONSULT: "1" },
    },
    { name: "repair-live", cwd: "opencode", args: ["script/validate-fork-repair.ts", "live"], env: liveEnv },
    { name: "repair-restore", cwd: "opencode", args: ["script/validate-fork-repair.ts", "restore"], env: liveEnv },
  ],
  scale: [
    {
      name: "performance",
      cwd: "opencode",
      args: ["script/validate-fork-performance.ts"],
      env: { ...liveEnv, FORK_GRAPH_PERF_ROOT: `${root}/scale` },
    },
    {
      name: "scale-e2e",
      cwd: "app",
      args: [
        "x",
        "playwright",
        "test",
        "e2e/session/session-graph-performance.spec.ts",
        "--output=/tmp/fork-v5-scale-e2e",
        "--reporter=line",
      ],
      env: {
        FORK_GRAPH_PERF_MANIFEST: `${root}/scale/performance.json`,
        PLAYWRIGHT_BASE_URL: "http://127.0.0.1:4472",
        PLAYWRIGHT_SERVER_PORT: "4192",
        PLAYWRIGHT_WORKERS: "1",
      },
    },
    { name: "pressure-fixture", cwd: "opencode", args: ["script/validate-fork-repair.ts", "fixture"], env: liveEnv },
    {
      name: "pressure",
      cwd: "opencode",
      args: ["script/validate-fork-pressure.ts"],
      env: {
        ...liveEnv,
        PLAYWRIGHT_BASE_URL: "http://127.0.0.1:4472",
        FORK_REPAIR_LIVE: "1",
        FORK_PRESSURE_OUTPUT: "/tmp/fork-v5-pressure-e2e",
      },
    },
  ],
}
commands.desktop = [
  {
    name: "electron",
    cwd: "desktop",
    args: ["scripts/validate-session-fork.ts"],
    env: {
      FORK_TEST_RENDERER: "http://localhost:5192/",
      FORK_TEST_DIRECTORY: `${root}/electron-project`,
      FORK_TEST_CONFIG: `${root}/config/opencode/opencode.json`,
      FORK_TEST_SCREENSHOT: "/tmp/fork-v5-electron.png",
    },
  },
]
commands.verify = [...commands.ui, ...commands.live, ...commands.integration, ...commands.scale]
assert.ok(commands[mode], "Choose checks, build, ui, live, resume, integration, scale, desktop or verify")
const results = []
for (const check of commands[mode]) {
  const log = `/tmp/fork-v5-${check.name}.log`
  console.log(`CHECK_START name=${check.name} log=${log}`)
  const started = Date.now()
  const fd = openSync(log, "w")
  const child = Bun.spawn([process.execPath, ...check.args], {
    cwd: path.join(repo, "packages", check.cwd),
    env: { ...process.env, ...check.env },
    stdout: fd,
    stderr: fd,
  })
  const code = await child.exited
  closeSync(fd)
  const result = { name: check.name, code, elapsed: Date.now() - started, log }
  results.push(result)
  console.log(`CHECK_END ${JSON.stringify(result)}`)
}
await Bun.write(`/tmp/fork-v5-${mode}-summary.json`, JSON.stringify(results, null, 2))
process.exitCode = results.some((result) => result.code !== 0) ? 1 : 0
