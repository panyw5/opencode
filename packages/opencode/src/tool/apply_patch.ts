import * as path from "path"
import { Effect, Schema } from "effect"
import * as Tool from "./tool"
import { Bus } from "../bus"
import { FileWatcher } from "../file/watcher"
import { InstanceState } from "@/effect/instance-state"
import { Patch } from "../patch"
import { toolDiff } from "@/file/safe-diff"
import { trimDiff } from "./edit"
import { assertExternalDirectoryEffect } from "./external-directory"
import { LSP } from "@/lsp/lsp"
import { AppFileSystem } from "@opencode-ai/core/filesystem"
import DESCRIPTION from "./apply_patch.txt"
import { File } from "../file"
import { Format } from "../format"
import * as Bom from "@/util/bom"
import { assertCurrent, withLocks } from "./file-mutation"
import { assertMutationText, assertSize } from "@/util/file-bounds"
import * as Log from "@opencode-ai/core/util/log"

const MAX_PATCH_FILES = 128
const MAX_PATCH_WORK_BYTES = 8 * 1024 * 1024
const log = Log.create({ service: "tool.apply_patch" })

export const Parameters = Schema.Struct({
  patchText: Schema.String.annotate({ description: "The full patch text that describes all changes to be made" }),
})

export const ApplyPatchTool = Tool.define(
  "apply_patch",
  Effect.gen(function* () {
    const lsp = yield* LSP.Service
    const afs = yield* AppFileSystem.Service
    const format = yield* Format.Service
    const bus = yield* Bus.Service

    const run = Effect.fn("ApplyPatchTool.execute")(function* (
      params: Schema.Schema.Type<typeof Parameters>,
      ctx: Tool.Context,
    ) {
      if (!params.patchText) {
        return yield* Effect.fail(new Error("patchText is required"))
      }
      ctx.abort.throwIfAborted()
      assertMutationText(params.patchText, "Patch text")

      // Parse the patch to get hunks
      let hunks: Patch.Hunk[]
      try {
        const parseResult = Patch.parsePatch(params.patchText)
        hunks = parseResult.hunks
      } catch (error) {
        return yield* Effect.fail(new Error(`apply_patch verification failed: ${error}`))
      }

      if (hunks.length === 0) {
        const normalized = params.patchText.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim()
        if (normalized === "*** Begin Patch\n*** End Patch") {
          return yield* Effect.fail(new Error("patch rejected: empty patch"))
        }
        return yield* Effect.fail(new Error("apply_patch verification failed: no hunks found"))
      }
      if (hunks.length > MAX_PATCH_FILES) {
        log.warn("patch file limit exceeded", { files: hunks.length, limit: MAX_PATCH_FILES })
        return yield* Effect.fail(
          new Error(`Patch exceeds the ${MAX_PATCH_FILES} file limit. Split it into smaller patches.`),
        )
      }
      log.debug("patch parsed", { files: hunks.length, bytes: Buffer.byteLength(params.patchText) })

      const instance = yield* InstanceState.context
      const paths = hunks.flatMap((hunk) => [
        path.resolve(instance.directory, hunk.path),
        ...(hunk.type === "update" && hunk.move_path ? [path.resolve(instance.directory, hunk.move_path)] : []),
      ])
      const keys = paths.map((file) => (process.platform === "win32" ? file.toLowerCase() : file))
      if (new Set(keys).size !== paths.length) {
        return yield* Effect.fail(
          new Error("Patch refers to a file more than once. Combine its updates under a single file header."),
        )
      }
      return yield* withLocks(
        paths,
        Effect.gen(function* () {
          // Validate file paths and check permissions
          const fileChanges: Array<{
            filePath: string
            oldContent: string
            newContent: string
            type: "add" | "update" | "delete" | "move"
            movePath?: string
            diff: string
            additions: number
            deletions: number
            bom: boolean
            beforeContent: string | null
            destinationContent?: string | null
          }> = []

          const diffs: string[] = []
          let totalBytes = 0
          const charge = (...items: (string | null)[]) => {
            for (const item of items) if (item !== null) totalBytes += Buffer.byteLength(item)
            assertSize(totalBytes, { kind: "Combined patch file and diff content", limit: MAX_PATCH_WORK_BYTES })
          }

          for (const hunk of hunks) {
            ctx.abort.throwIfAborted()
            const filePath = path.resolve(instance.directory, hunk.path)
            yield* assertExternalDirectoryEffect(ctx, filePath)

            switch (hunk.type) {
              case "add": {
                const beforeContent = (yield* afs.existsSafe(filePath))
                  ? (yield* Bom.readFile(afs, filePath, ctx.abort)).text
                  : null
                const oldContent = beforeContent ?? ""
                const newContent =
                  hunk.contents.length === 0 || hunk.contents.endsWith("\n") ? hunk.contents : `${hunk.contents}\n`
                const next = Bom.split(newContent)
                assertMutationText(next.text, "Patched file")
                charge(oldContent, next.text)
                const { patch, additions, deletions } = yield* toolDiff(filePath, oldContent, next.text, ctx.abort)
                const diff = trimDiff(patch)
                charge(diff)

                fileChanges.push({
                  filePath,
                  oldContent,
                  newContent: next.text,
                  type: "add",
                  diff,
                  additions,
                  deletions,
                  bom: next.bom,
                  beforeContent,
                })

                diffs.push(diff)
                break
              }

              case "update": {
                // Check if file exists for update
                const stats = yield* afs.stat(filePath).pipe(Effect.catch(() => Effect.succeed(undefined)))
                if (!stats || stats.type === "Directory") {
                  return yield* Effect.fail(
                    new Error(`apply_patch verification failed: Failed to read file to update: ${filePath}`),
                  )
                }

                const source = yield* Bom.readFile(afs, filePath, ctx.abort)
                const oldContent = source.text
                charge(oldContent)
                let newContent = oldContent
                let bom = source.bom

                // Apply the update chunks to get new content
                try {
                  const fileUpdate = Patch.deriveNewContentsFromChunks(
                    filePath,
                    hunk.chunks,
                    Bom.join(source.text, source.bom),
                    false,
                  )
                  newContent = fileUpdate.content
                  bom = fileUpdate.bom
                } catch (error) {
                  return yield* Effect.fail(new Error(`apply_patch verification failed: ${error}`))
                }

                assertMutationText(newContent, "Patched file")
                const movePath = hunk.move_path ? path.resolve(instance.directory, hunk.move_path) : undefined
                yield* assertExternalDirectoryEffect(ctx, movePath)
                const destinationContent =
                  movePath && (yield* afs.existsSafe(movePath))
                    ? (yield* Bom.readFile(afs, movePath, ctx.abort)).text
                    : null
                charge(newContent, destinationContent)
                const { patch, additions, deletions } = yield* toolDiff(filePath, oldContent, newContent, ctx.abort)
                const diff = trimDiff(patch)
                charge(diff)

                fileChanges.push({
                  filePath,
                  oldContent,
                  newContent,
                  type: hunk.move_path ? "move" : "update",
                  movePath,
                  diff,
                  additions,
                  deletions,
                  bom,
                  beforeContent: oldContent,
                  destinationContent,
                })

                diffs.push(diff)
                break
              }

              case "delete": {
                const source = yield* Bom.readFile(afs, filePath, ctx.abort).pipe(
                  Effect.catch((error) =>
                    Effect.fail(
                      new Error(
                        `apply_patch verification failed: ${error instanceof Error ? error.message : String(error)}`,
                      ),
                    ),
                  ),
                )
                const contentToDelete = source.text
                charge(contentToDelete)
                const { patch, deletions } = yield* toolDiff(filePath, contentToDelete, "", ctx.abort)
                const deleteDiff = trimDiff(patch)
                charge(deleteDiff)

                fileChanges.push({
                  filePath,
                  oldContent: contentToDelete,
                  newContent: "",
                  type: "delete",
                  diff: deleteDiff,
                  additions: 0,
                  deletions,
                  bom: source.bom,
                  beforeContent: contentToDelete,
                })

                diffs.push(deleteDiff)
                break
              }
            }
          }
          const totalDiff = diffs.join("\n") + "\n"
          log.debug("patch verification completed", { files: fileChanges.length, bytes: totalBytes })

          // Build per-file metadata for UI rendering (used for both permission and result)
          const files = fileChanges.map((change) => ({
            filePath: change.filePath,
            relativePath: path.relative(instance.worktree, change.movePath ?? change.filePath).replaceAll("\\", "/"),
            type: change.type,
            patch: change.diff,
            additions: change.additions,
            deletions: change.deletions,
            movePath: change.movePath,
          }))

          // Check permissions if needed
          const relativePaths = fileChanges.map((c) =>
            path.relative(instance.worktree, c.filePath).replaceAll("\\", "/"),
          )
          yield* ctx.ask({
            permission: "edit",
            patterns: relativePaths,
            always: ["*"],
            metadata: {
              filepath: relativePaths.join(", "),
              diff: totalDiff,
              files,
            },
          })

          // Apply the changes
          const updates: Array<{ file: string; event: "add" | "change" | "unlink" }> = []

          for (const change of fileChanges) {
            yield* assertCurrent(afs, change.filePath, change.beforeContent, ctx.abort)
            if (change.movePath)
              yield* assertCurrent(afs, change.movePath, change.destinationContent ?? null, ctx.abort)
          }
          ctx.abort.throwIfAborted()
          for (const change of fileChanges) {
            yield* assertCurrent(afs, change.filePath, change.beforeContent, ctx.abort)
            if (change.movePath)
              yield* assertCurrent(afs, change.movePath, change.destinationContent ?? null, ctx.abort)
            log.debug("applying patch change", { filepath: change.filePath, type: change.type })
            const edited = change.type === "delete" ? undefined : (change.movePath ?? change.filePath)
            switch (change.type) {
              case "add":
                // Create parent directories (recursive: true is safe on existing/root dirs)

                yield* afs.writeWithDirs(change.filePath, Bom.join(change.newContent, change.bom))
                yield* ctx.recordFileChange?.({
                  tool: "apply_patch",
                  file: change.filePath,
                  before: change.beforeContent,
                  after: change.newContent,
                }) ?? Effect.void
                updates.push({ file: change.filePath, event: "add" })
                break

              case "update":
                yield* afs.writeWithDirs(change.filePath, Bom.join(change.newContent, change.bom))
                yield* ctx.recordFileChange?.({
                  tool: "apply_patch",
                  file: change.filePath,
                  before: change.oldContent,
                  after: change.newContent,
                }) ?? Effect.void
                updates.push({ file: change.filePath, event: "change" })
                break

              case "move":
                if (change.movePath) {
                  // Create parent directories (recursive: true is safe on existing/root dirs)

                  yield* afs.writeWithDirs(change.movePath!, Bom.join(change.newContent, change.bom))
                  yield* ctx.recordFileChange?.({
                    tool: "apply_patch",
                    file: change.movePath,
                    before: change.destinationContent ?? null,
                    after: change.newContent,
                  }) ?? Effect.void
                  yield* afs.remove(change.filePath)
                  yield* ctx.recordFileChange?.({
                    tool: "apply_patch",
                    file: change.filePath,
                    before: change.oldContent,
                    after: null,
                  }) ?? Effect.void
                  updates.push({ file: change.filePath, event: "unlink" })
                  updates.push({ file: change.movePath, event: "add" })
                }
                break

              case "delete":
                yield* afs.remove(change.filePath)
                yield* ctx.recordFileChange?.({
                  tool: "apply_patch",
                  file: change.filePath,
                  before: change.oldContent,
                  after: null,
                }) ?? Effect.void
                updates.push({ file: change.filePath, event: "unlink" })
                break
            }

            if (edited) {
              if (yield* format.file(edited)) {
                const formatted = yield* Bom.syncFile(afs, edited, change.bom)
                yield* ctx.recordFileChange?.({
                  tool: "apply_patch",
                  file: edited,
                  before: change.newContent,
                  after: formatted,
                  source: "formatter",
                }) ?? Effect.void
              }
              yield* bus.publish(File.Event.Edited, { file: edited })
            }
          }

          // Publish file change events
          for (const update of updates) {
            yield* bus.publish(FileWatcher.Event.Updated, update)
          }

          // Notify LSP of file changes and collect diagnostics
          for (const change of fileChanges) {
            if (change.type === "delete") continue
            const target = change.movePath ?? change.filePath
            yield* lsp.touchFile(target, "document")
          }
          const diagnostics = yield* lsp.diagnostics()

          // Generate output summary
          const summaryLines = fileChanges.map((change) => {
            if (change.type === "add") {
              return `A ${path.relative(instance.worktree, change.filePath).replaceAll("\\", "/")}`
            }
            if (change.type === "delete") {
              return `D ${path.relative(instance.worktree, change.filePath).replaceAll("\\", "/")}`
            }
            const target = change.movePath ?? change.filePath
            return `M ${path.relative(instance.worktree, target).replaceAll("\\", "/")}`
          })
          let output = `Success. Updated the following files:\n${summaryLines.join("\n")}`

          for (const change of fileChanges) {
            if (change.type === "delete") continue
            const target = change.movePath ?? change.filePath
            const block = LSP.Diagnostic.report(target, diagnostics[AppFileSystem.normalizePath(target)] ?? [])
            if (!block) continue
            const rel = path.relative(instance.worktree, target).replaceAll("\\", "/")
            output += `\n\nLSP errors detected in ${rel}, please fix:\n${block}`
          }

          return {
            title: output,
            metadata: {
              diff: totalDiff,
              files,
              diagnostics,
            },
            output,
          }
        }),
      )
    })

    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context) =>
        run(params, ctx).pipe(Effect.orDie),
    }
  }),
)
