import { formatPatch, structuredPatch } from "diff"

export type DiffJob = { file: string; before: string; after: string; preview: boolean }

// Keep the worker entry independent of the app runtime and database.
export function computeDiff({ file, before, after, preview }: DiffJob) {
  const patch = structuredPatch(file, file, before, after, preview ? "old" : undefined, preview ? "new" : undefined, {
    ...(preview ? { context: Infinity, ignoreWhitespace: true } : {}),
    timeout: 2000,
  })
  if (!patch) throw new Error("File diff exceeded the 2 second computation limit")
  let additions = 0
  let deletions = 0
  for (const hunk of patch.hunks) {
    for (const line of hunk.lines) {
      if (line.startsWith("+")) additions++
      if (line.startsWith("-")) deletions++
    }
  }
  return { patch: formatPatch(patch), additions, deletions, detail: preview ? patch : undefined }
}

export type DiffReply = { result: ReturnType<typeof computeDiff> } | { error: string }
