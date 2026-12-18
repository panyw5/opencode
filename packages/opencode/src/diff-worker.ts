import { parentPort } from "node:worker_threads"
import { computeDiff, type DiffJob, type DiffReply } from "./file/diff-job"

function run(input: DiffJob): DiffReply {
  try {
    return { result: computeDiff(input) }
  } catch (error) {
    return { error: error instanceof Error ? error.message : "File diff failed" }
  }
}

if (parentPort) {
  const port = parentPort
  port.once("message", (input) => port.postMessage(run(input)))
} else {
  process.once("message", (input: DiffJob) => process.send!(run(input)))
}
