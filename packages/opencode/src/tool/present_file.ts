import { Effect, Schema } from "effect"
import path from "node:path"
import { realpath } from "node:fs/promises"
import * as Log from "@opencode-ai/core/util/log"
import { InstanceState } from "@/effect/instance-state"
import { assertExternalDirectoryEffect } from "./external-directory"
import * as Tool from "./tool"
import DESCRIPTION from "./present_file.txt"
import { snapshot, type PresentationArtifact, type PresentationPurpose } from "@/session/presentation"

const log = Log.create({ service: "tool.present_file" })

export const MAX_PRESENT_FILES = 8
const MAX_PATH = 4096
const MAX_CAPTION = 240

const Item = Schema.Struct({
  filePath: Schema.String.annotate({ description: "Image path (absolute or relative to the workspace)" }),
  caption: Schema.optional(Schema.String).annotate({ description: "Caption shown under this image" }),
})

export const Parameters = Schema.Struct({
  filePath: Schema.optional(Schema.String).annotate({
    description: "Single image path to present (absolute or relative to the workspace). Mutually exclusive with files.",
  }),
  files: Schema.optional(Schema.Array(Item)).annotate({
    description: `Several images (1-${MAX_PRESENT_FILES}) presented together as one group, in order. Mutually exclusive with filePath.`,
  }),
  layout: Schema.optional(Schema.Literals(["row"])).annotate({
    description: "Group layout for files. Only 'row' (single horizontal row) is supported.",
  }),
  purpose: Schema.optional(Schema.Literals(["result", "verification", "diagram"])),
  caption: Schema.optional(Schema.String).annotate({
    description: "Caption for the single image, or the shared group description when files is used.",
  }),
})

export type PresentFileParams = {
  filePath?: string
  files?: ReadonlyArray<{ filePath: string; caption?: string }>
  layout?: "row"
  purpose?: PresentationPurpose
  caption?: string
}

export type PresentFileRequest =
  | { kind: "single"; filePath: string; caption?: string }
  | { kind: "group"; items: { filePath: string; caption?: string }[]; layout: "row"; caption?: string }

const clip = (value: string | undefined) =>
  value === undefined ? undefined : Array.from(value).slice(0, MAX_CAPTION).join("") || undefined

/** Validates the mutually exclusive single/group parameter shapes. */
export function normalizePresentFileParams(params: PresentFileParams): PresentFileRequest {
  const hasPath = params.filePath !== undefined
  const hasFiles = params.files !== undefined
  if (hasPath && hasFiles) throw new Error("present_file accepts either filePath or files, not both")
  if (!hasPath && !hasFiles) throw new Error("present_file requires filePath or a nonempty files array")
  if (hasPath) {
    if (params.layout !== undefined) throw new Error("present_file layout is only valid with files")
    if (!params.filePath) throw new Error("present_file filePath must be nonempty")
    if (params.filePath.length > MAX_PATH) throw new Error("present_file filePath is too long")
    return { kind: "single", filePath: params.filePath, caption: clip(params.caption) }
  }
  const files = params.files ?? []
  if (files.length === 0) throw new Error("present_file files must be a nonempty array")
  if (files.length > MAX_PRESENT_FILES)
    throw new Error(`present_file files accepts at most ${MAX_PRESENT_FILES} images`)
  return {
    kind: "group",
    layout: params.layout ?? "row",
    caption: clip(params.caption),
    items: files.map((item, index) => {
      if (!item.filePath) throw new Error(`present_file files[${index}].filePath must be nonempty`)
      if (item.filePath.length > MAX_PATH) throw new Error(`present_file files[${index}].filePath is too long`)
      return { filePath: item.filePath, caption: clip(item.caption) }
    }),
  }
}

export const PresentFileTool = Tool.define(
  "present_file",
  Effect.gen(function* () {
    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: PresentFileParams, ctx: Tool.Context) =>
        Effect.gen(function* () {
          const instance = yield* InstanceState.context
          const request = yield* Effect.try({
            try: () => normalizePresentFileParams(params),
            catch: (error) => (error instanceof Error ? error : new Error(String(error))),
          }).pipe(Effect.orDie)
          const items =
            request.kind === "single" ? [{ filePath: request.filePath, caption: request.caption }] : request.items
          log.info("present_file start", { sessionID: ctx.sessionID, kind: request.kind, count: items.length })

          // Authorize every path before writing any snapshot so a denied item never leaves a partial group.
          const authorized: { canonicalPath: string; caption?: string }[] = []
          for (const [index, item] of items.entries()) {
            const sourcePath = path.isAbsolute(item.filePath)
              ? item.filePath
              : path.join(instance.directory, item.filePath)
            const canonicalPath = yield* Effect.tryPromise({
              try: () => realpath(sourcePath),
              catch: () => new Error(`File not found: ${sourcePath}`),
            }).pipe(Effect.orDie)
            yield* assertExternalDirectoryEffect(ctx, canonicalPath, { kind: "file" })
            yield* ctx.ask({
              permission: "read",
              patterns: [path.relative(instance.worktree, canonicalPath)],
              always: ["*"],
              metadata: {},
            })
            log.info("present_file authorized", { sessionID: ctx.sessionID, index, canonicalPath })
            authorized.push({ canonicalPath, caption: item.caption })
          }

          const artifacts: PresentationArtifact[] = []
          for (const [index, item] of authorized.entries()) {
            const artifact = yield* Effect.tryPromise({
              try: () =>
                snapshot({
                  sessionID: ctx.sessionID,
                  sourcePath: item.canonicalPath,
                  purpose: params.purpose ?? "result",
                  caption: item.caption,
                }),
              catch: (error) =>
                new Error(
                  `${request.kind === "group" ? `files[${index}]: ` : ""}${error instanceof Error ? error.message : String(error)}`,
                ),
            }).pipe(Effect.orDie)
            log.info("present_file snapshot", { sessionID: ctx.sessionID, index, artifactID: artifact.artifactID })
            artifacts.push(artifact)
          }

          if (request.kind === "single") {
            const artifact = artifacts[0]
            return {
              title: artifact.filename,
              metadata: { presentation: artifact } as Record<string, unknown>,
              output: `Presented ${artifact.filename} (${artifact.mime}).`,
            }
          }
          return {
            title: `${artifacts.length} images`,
            metadata: {
              // `presentation` keeps older renderers showing the first image of a group.
              presentation: artifacts[0],
              presentations: artifacts,
              layout: request.layout,
              ...(request.caption ? { caption: request.caption } : {}),
            } as Record<string, unknown>,
            output: [
              `Presented ${artifacts.length} images in a ${request.layout}:`,
              ...artifacts.map((artifact, index) => `${index + 1}. ${artifact.filename} (${artifact.mime})`),
            ].join("\n"),
          }
        }),
    }
  }),
)
