import { sentryVitePlugin } from "@sentry/vite-plugin"
import { defineConfig } from "electron-vite"
import appPlugin from "@opencode-ai/app/vite"
import * as fs from "node:fs/promises"
import { existsSync } from "node:fs"
import path from "node:path"

// Terminals hosted inside an Electron app (VS Code/Cursor/Devin, …) leak
// ELECTRON_RUN_AS_NODE=1 into child env, which makes electron-vite spawn the
// Electron binary in pure-Node mode — the main bundle then dies on
// `import { BrowserWindow } from "electron"`. Strip it for spawned processes.
delete process.env.ELECTRON_RUN_AS_NODE

const OPENCODE_SERVER_DIST = path.resolve(import.meta.dirname, "../opencode/dist/node")

function restoreStandardBackdropFilter(css: string) {
  return css.replace(/(-webkit-backdrop-filter\s*:\s*([^;{}]+);)(?!\s*backdrop-filter\s*:)/g, "$1backdrop-filter:$2;")
}

function preserveBackdropFilter() {
  return {
    name: "opencode:preserve-standard-backdrop-filter",
    generateBundle(_options, bundle) {
      for (const asset of Object.values(bundle)) {
        if (asset.type !== "asset" || !asset.fileName.endsWith(".css") || typeof asset.source !== "string") continue
        asset.source = restoreStandardBackdropFilter(asset.source)
      }
    },
  }
}

const channel = (() => {
  const raw = process.env.OPENCODE_CHANNEL
  if (raw === "dev" || raw === "beta" || raw === "prod") return raw
  if (process.env.OPENCODE_CHANNEL === "latest") return "prod"
  return "dev"
})()

function targetArch() {
  const rustTarget = process.env.RUST_TARGET
  if (rustTarget?.includes("aarch64") || rustTarget?.includes("arm64")) return "arm64"
  if (rustTarget?.includes("x86_64")) return "x64"
  return process.arch
}

const nodePtyPkg = `@lydell/node-pty-${process.platform}-${targetArch()}`

const sentry =
  process.env.SENTRY_AUTH_TOKEN && process.env.SENTRY_ORG && process.env.SENTRY_PROJECT
    ? sentryVitePlugin({
        authToken: process.env.SENTRY_AUTH_TOKEN,
        org: process.env.SENTRY_ORG,
        project: process.env.SENTRY_PROJECT,
        telemetry: false,
        release: {
          name: process.env.SENTRY_RELEASE ?? process.env.VITE_SENTRY_RELEASE,
        },
        sourcemaps: {
          assets: "./out/renderer/**",
          filesToDeleteAfterUpload: "./out/renderer/**/*.map",
        },
      })
    : false

export default defineConfig({
  main: {
    define: {
      "import.meta.env.OPENCODE_CHANNEL": JSON.stringify(channel),
    },
    build: {
      minify: "esbuild",
      rollupOptions: {
        input: {
          index: "src/main/index.ts",
          sidecar: "src/main/sidecar.ts",
          "remote-worker": "src/main/remote-worker.ts",
        },
        // Keep this identical to electron-vite's Node 20.11+ shim. Its regex insertion can
        // corrupt bundled TypeScript, while a Rollup banner places the shim safely.
        output: {
          banner: `
// -- CommonJS Shims --
import __cjs_mod__ from 'node:module';
const __filename = import.meta.filename;
const __dirname = import.meta.dirname;
const require = __cjs_mod__.createRequire(import.meta.url);
`,
        },
      },
      // `@opencode-ai/util` is a private, source-only workspace package whose
      // exports map points at `.ts` files. If it is externalized (it is a
      // declared dependency), the packaged main process crashes on startup
      // trying to `import`/`require` TypeScript, so force-bundle it instead.
      externalizeDeps: {
        include: [nodePtyPkg],
        exclude: [
          "@opencode-ai/util",
          "@opencode-ai/remote-tunnel",
          "@opentunnel/client",
          "@opentunnel/protocol",
          "effect",
          // electron-dl (via electron-context-menu) is ESM and does
          // `import { BrowserWindow } from "electron"`, which resolves to the
          // npm stub (a path string, no exports) when externalized. Bundling
          // keeps its electron import on the Electron builtin.
          "electron-context-menu",
          "electron-dl",
        ],
      },
    },
    plugins: [
      {
        name: "opencode:node-pty-narrower",
        enforce: "pre",
        resolveId(s) {
          if (s === "@lydell/node-pty") return nodePtyPkg
        },
      },
      {
        name: "opencode:virtual-server-module",
        enforce: "pre",
        buildStart() {
          // Fail fast: the server bundle is produced by `bun script/build-node.ts`
          // in packages/opencode (normally via the desktop predev/prebuild hooks).
          // Without this check the failure surfaces ~15s later inside writeBundle
          // as a cryptic ENOENT on the dist/node directory.
          const entry = path.join(OPENCODE_SERVER_DIST, "node.js")
          if (!existsSync(entry)) {
            this.error(
              `opencode server bundle missing: ${entry}\n` +
                `Run \`bun script/build-node.ts\` in packages/opencode, or use ` +
                `\`bun run dev\`/\`bun run build\` so the predev/prebuild hooks generate it.`,
            )
          }
        },
        resolveId(id) {
          if (id === "virtual:opencode-server") return path.join(OPENCODE_SERVER_DIST, "node.js")
        },
      },
      {
        name: "opencode:copy-server-assets",
        async writeBundle(options) {
          const chunks = path.join(options.dir ?? "./out/main", "chunks")
          await fs.mkdir(chunks, { recursive: true })
          for (const l of await fs.readdir(OPENCODE_SERVER_DIST)) {
            if (!l.endsWith(".wasm")) continue
            await fs.writeFile(path.join(chunks, l), await fs.readFile(`${OPENCODE_SERVER_DIST}/${l}`))
          }
          await fs.copyFile(path.join(OPENCODE_SERVER_DIST, "photon-worker.js"), path.join(chunks, "photon-worker.js"))
          await fs.copyFile(path.join(OPENCODE_SERVER_DIST, "diff-worker.js"), path.join(chunks, "diff-worker.js"))
        },
      },
    ],
  },
  preload: {
    build: {
      minify: "esbuild",
      rollupOptions: {
        input: { index: "src/preload/index.ts" },
        output: {
          format: "cjs",
          entryFileNames: "[name].js",
        },
      },
    },
  },
  renderer: {
    server: {
      // Strict port so a colliding foreign dev server (e.g. another project
      // bound to *:5199) can never silently serve stale modules to the app.
      port: Number(process.env.OPENCODE_RENDERER_PORT) || 5199,
      strictPort: true,
    },
    resolve: {
      alias: {
        "@opencode-ai/ui/font-loader": path.resolve(import.meta.dirname, "../ui/src/font-loader.desktop.ts"),
      },
    },
    plugins: [appPlugin, sentry, preserveBackdropFilter()],
    publicDir: "../../../app/public",
    root: "src/renderer",
    build: {
      sourcemap: false,
      rollupOptions: {
        input: {
          main: "src/renderer/index.html",
          loading: "src/renderer/loading.html",
        },
      },
    },
  },
})
