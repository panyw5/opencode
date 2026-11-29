import path from "node:path"
import { mkdir, writeFile } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { fileURLToPath } from "node:url"
import { Effect } from "effect"
import * as Log from "@opencode-ai/core/util/log"
import { InstanceState } from "@/effect/instance-state"

const log = Log.create({ service: "tool.external-attachment" })

export const MAX_IMAGE_BYTES = 20 * 1024 * 1024

const EXT_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
  ".heic": "image/heic",
}

/** Composer file mentions arrive as text/plain regardless of the real type, so
    sniff the filename extension as a fallback for image detection. */
export function imageMime(part: { mime: string; filename?: string }) {
  if (part.mime.startsWith("image/")) return part.mime
  return EXT_MIME[path.extname(part.filename ?? "").toLowerCase()]
}

/** Materialize an image file part to a location an external agent can open.
    file:// URLs yield their absolute path, data: URLs are written under the
    project tmp attachments dir (same convention as browser screenshots), and
    remote URLs pass through. Unreadable or oversized payloads are dropped so a
    cleaned-up temp file never fails the prompt. */
export const resolveImagePath = Effect.fn("ExternalAttachment.resolveImagePath")(function* (part: {
  mime: string
  filename?: string
  url: string
  source?: unknown
}) {
  const source = part.source as { path?: string } | undefined
  if (source?.path) return source.path
  const url = part.url
  if (url.startsWith("file:")) return fileURLToPath(url)
  if (!url.startsWith("data:")) return url
  const comma = url.indexOf(",")
  if (comma <= 5 || !url.slice(5, comma).endsWith(";base64")) return undefined
  const data = Buffer.from(url.slice(comma + 1), "base64")
  if (data.length > MAX_IMAGE_BYTES) {
    log.warn("dropping oversized image attachment", { filename: part.filename })
    return undefined
  }
  const instance = yield* InstanceState.context
  const dir = path.join(instance.worktree, ".opencode", "tmp", "attachments")
  const ext = path.extname(part.filename ?? "") || `.${part.mime.split("/")[1] ?? "png"}`
  const target = path.join(
    dir,
    `attach-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}${ext}`,
  )
  yield* Effect.tryPromise({
    try: async () => {
      await mkdir(dir, { recursive: true })
      await writeFile(target, data, { flag: "wx" })
    },
    catch: (error) => new Error(error instanceof Error ? error.message : String(error)),
  })
  return target
})
