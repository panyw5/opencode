import { fork } from "node:child_process"
import { Worker } from "node:worker_threads"
import { fileURLToPath } from "node:url"
import { Effect, Semaphore } from "effect"
import * as Log from "@opencode-ai/core/util/log"
import { computeDiff, type DiffJob, type DiffReply } from "./diff-job"

const log = Log.create({ service: "file.diff" })
const slots = Semaphore.makeUnsafe(2)

function isolated(input: DiffJob, signal: AbortSignal) {
  const url = new URL(import.meta.url.endsWith(".ts") ? "../diff-worker.ts" : "./diff-worker.js", import.meta.url)
  return new Promise<ReturnType<typeof computeDiff>>((resolve, reject) => {
    signal.throwIfAborted()
    // Bun embeds worker entrypoints in the compiled CLI. Desktop runs a fresh
    // Node process with its own heap, even when the host is Electron.
    const worker = process.versions.bun ? new Worker(url) : undefined
    const child = worker
      ? undefined
      : fork(fileURLToPath(url), [], {
          execArgv: ["--max-old-space-size=192"],
          env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", NODE_OPTIONS: "" },
          stdio: ["ignore", "ignore", "ignore", "ipc"],
        })
    let settled = false
    const finish = (reply: DiffReply) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener("abort", abort)
      if (child?.exitCode === null && !child.killed) child.kill("SIGKILL")
      if (worker) void worker.terminate()
      if ("error" in reply) reject(new Error(reply.error))
      else resolve(reply.result)
    }
    const abort = () => finish({ error: "File diff cancelled" })
    const timer = setTimeout(() => finish({ error: "File diff worker timed out" }), 8000)
    signal.addEventListener("abort", abort, { once: true })
    const failed = () => finish({ error: "File diff worker exited without a result" })
    log.info("worker started", { pid: child?.pid, thread: worker?.threadId, preview: input.preview })
    if (child) {
      child.once("error", failed).once("exit", failed).once("message", finish)
      child.send(input, (error) => {
        if (error) failed()
      })
    }
    if (worker) {
      worker.once("error", failed).once("exit", failed).once("message", finish)
      worker.postMessage(input)
    }
  })
}

function diff(job: DiffJob, signal?: AbortSignal) {
  return Effect.tryPromise({
    try: async (cancel) => {
      const combined = signal ? AbortSignal.any([signal, cancel]) : cancel
      combined.throwIfAborted()
      const bytes = Buffer.byteLength(job.before) + Buffer.byteLength(job.after)
      if (bytes > 8 * 1024 * 1024) throw new Error("File diff inputs exceed 8 MiB")
      // Even small, newline-dense files can trigger quadratic diff work.
      if (bytes < 32 * 1024 && (job.before + job.after).split("\n", 257).length <= 256) return computeDiff(job)
      const result = await isolated(job, combined)
      log.info("worker completed", { bytes, additions: result.additions, deletions: result.deletions })
      return result
    },
    catch: (error) => {
      log.warn("diff failed", { preview: job.preview, cancelled: signal?.aborted })
      return error instanceof Error ? error : new Error("File diff failed")
    },
  }).pipe(slots.withPermits(1))
}

export function toolDiff(file: string, before: string, after: string, signal?: AbortSignal) {
  return diff({ file, before, after, preview: false }, signal).pipe(Effect.orDie)
}

export function previewDiff(file: string, before: string, after: string) {
  return diff({ file, before, after, preview: true })
}
