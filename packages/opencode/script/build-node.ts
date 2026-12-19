#!/usr/bin/env bun

import { Script } from "@opencode-ai/script"
import fs from "fs"
import path from "path"
import { fileURLToPath } from "url"
import { acquireBuildLock, publishDir } from "./build-utils.ts"

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const dir = path.resolve(__dirname, "..")

process.chdir(dir)

const generated = await import("./generate.ts")

// Load migrations from migration directories
const migrationDirs = (
  await fs.promises.readdir(path.join(dir, "migration"), {
    withFileTypes: true,
  })
)
  .filter((entry) => entry.isDirectory() && /^\d{4}\d{2}\d{2}\d{2}\d{2}\d{2}/.test(entry.name))
  .map((entry) => entry.name)
  .sort()

const migrations = await Promise.all(
  migrationDirs.map(async (name) => {
    const file = path.join(dir, "migration", name, "migration.sql")
    const sql = await Bun.file(file).text()
    const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(name)
    const timestamp = match
      ? Date.UTC(
          Number(match[1]),
          Number(match[2]) - 1,
          Number(match[3]),
          Number(match[4]),
          Number(match[5]),
          Number(match[6]),
        )
      : 0
    return { sql, timestamp, name }
  }),
)
console.log(`Loaded ${migrations.length} migrations`)

// Serialize with build.ts and publish atomically: the desktop electron-vite
// build reads dist/node at bundle time, so it must never observe a partial
// tree — and must never be erased by a concurrent platform build.
const release = await acquireBuildLock("build-node")
try {
  const staging = path.join(dir, "dist/.stg/node")
  await fs.promises.rm(path.join(dir, "dist/.stg"), { recursive: true, force: true })
  await fs.promises.mkdir(staging, { recursive: true })

  await Bun.build({
    target: "node",
    entrypoints: ["./src/node.ts", "./src/photon-worker.ts", "./src/diff-worker.ts"],
    outdir: staging,
    format: "esm",
    minify: true,
    sourcemap: "linked",
    external: ["jsonc-parser", "@lydell/node-pty"],
    define: {
      OPENCODE_MIGRATIONS: JSON.stringify(migrations),
      OPENCODE_MODELS_DEV: generated.modelsData,
      OPENCODE_VERSION: `'${Script.version}'`,
      OPENCODE_CHANNEL: `'${Script.channel}'`,
    },
    files: {
      "opencode-web-ui.gen.ts": "",
    },
  })

  await publishDir(staging, path.join(dir, "dist/node"))
} finally {
  await release()
}

console.log("Build complete")
