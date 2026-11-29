import { Effect, Schema } from "effect"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { pathToFileURL } from "node:url"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/unstable/http"
import { InstanceState } from "@/effect/instance-state"
import * as Tool from "./tool"
import DESCRIPTION from "./generate_image.txt"
import { snapshot } from "@/session/presentation"
import { sniffAttachmentMime } from "@/util/media"

const DEFAULT_BASE_URL = "http://localhost:8090"
const TIMEOUT_MS = 300 * 1000

const Parameters = Schema.Struct({
  prompt: Schema.String.annotate({ description: "Text description of the image to generate" }),
  model: Schema.String.annotate({
    description: "Backend model registered with the image gateway. Defaults to gpt-image-2.",
    default: "gpt-image-2",
  }).pipe(Schema.optional, Schema.withDecodingDefault(Effect.succeed("gpt-image-2"))),
  size: Schema.Literals(["1024x1024", "1536x1024", "1024x1536"])
    .annotate({
      description: "Image dimensions: square, landscape, or portrait. Defaults to 1024x1024.",
      default: "1024x1024",
    })
    .pipe(Schema.optional, Schema.withDecodingDefault(Effect.succeed("1024x1024" as const))),
  caption: Schema.optional(
    Schema.String.annotate({ description: "Short caption shown with the presented image" }),
  ),
})

const ImagesResponse = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      b64_json: Schema.optional(Schema.String),
      url: Schema.optional(Schema.String),
    }),
  ),
})

const EXTENSIONS: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
}

// Generated images go to the same gitignored tmp attachments dir as browser
// screenshots so they stay reusable: present them again with present_file or
// hand the path to other tools.
const saveImageFile = Effect.fn("generate_image.save")(function* (bytes: Uint8Array, ext: string) {
  const instance = yield* InstanceState.context
  const dir = path.join(instance.worktree, ".opencode", "tmp", "attachments")
  const filename = `image-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}${ext}`
  const target = path.join(dir, filename)
  yield* Effect.tryPromise({
    try: async () => {
      await mkdir(dir, { recursive: true })
      await writeFile(target, bytes, { flag: "wx" })
    },
    catch: (error) => new Error(error instanceof Error ? error.message : String(error)),
  })
  return target
})

export const GenerateImageTool = Tool.define(
  "generate_image",
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient

    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context) =>
        Effect.gen(function* () {
          const apiKey = process.env.AXONHUB_API_KEY?.trim()
          if (!apiKey) {
            throw new Error(
              "Image generation is not configured. Set the AXONHUB_API_KEY environment variable (and AXONHUB_BASE_URL if the gateway is not at http://localhost:8090), then restart opencode.",
            )
          }
          const base = (process.env.AXONHUB_BASE_URL?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, "")
          const endpoint = `${base}/v1/images/generations`

          yield* ctx.ask({
            permission: "generate_image",
            patterns: [endpoint],
            always: ["*"],
            metadata: { url: endpoint, model: params.model, size: params.size },
          })

          const request = yield* HttpClientRequest.post(endpoint).pipe(
            HttpClientRequest.setHeaders({ Authorization: `Bearer ${apiKey}` }),
            HttpClientRequest.bodyJson({
              model: params.model,
              prompt: params.prompt,
              n: 1,
              size: params.size,
              response_format: "b64_json",
            }),
          )
          const response = yield* http.execute(request).pipe(
            Effect.timeoutOrElse({
              duration: TIMEOUT_MS,
              orElse: () => Effect.die(new Error("Image generation request timed out")),
            }),
          )
          if (response.status >= 400) {
            const body = (yield* response.text).slice(0, 500)
            throw new Error(`Image generation failed (HTTP ${response.status}): ${body}`)
          }

          const parsed = yield* HttpClientResponse.schemaBodyJson(ImagesResponse)(response).pipe(
            Effect.catch(() => Effect.die(new Error("Image gateway returned an unreadable response"))),
          )
          const item = parsed.data[0]
          if (!item) throw new Error("Image gateway returned no image data")

          let bytes: Uint8Array
          if (item.b64_json) {
            bytes = Buffer.from(item.b64_json, "base64")
          } else if (item.url && /^https?:\/\//.test(item.url)) {
            // Hosted image URLs (e.g. estuary) expire — download and persist.
            const imageResponse = yield* http.execute(HttpClientRequest.get(item.url)).pipe(
              Effect.timeoutOrElse({
                duration: TIMEOUT_MS,
                orElse: () => Effect.die(new Error("Image download timed out")),
              }),
            )
            if (imageResponse.status >= 400) {
              throw new Error(`Image download failed (HTTP ${imageResponse.status})`)
            }
            bytes = new Uint8Array(yield* imageResponse.arrayBuffer)
          } else {
            throw new Error("Image gateway returned neither b64_json nor a downloadable url")
          }

          const mime = sniffAttachmentMime(bytes, "image/png")
          const filePath = yield* saveImageFile(bytes, EXTENSIONS[mime] ?? ".png")

          const caption =
            params.caption === undefined ? undefined : Array.from(params.caption).slice(0, 240).join("")
          const artifact = yield* Effect.tryPromise({
            try: () =>
              snapshot({
                sessionID: ctx.sessionID,
                sourcePath: filePath,
                purpose: "result",
                caption,
              }),
            catch: (error) => new Error(error instanceof Error ? error.message : String(error)),
          }).pipe(Effect.option)

          const presented = artifact._tag === "Some"
          return {
            title: presented ? artifact.value.filename : path.basename(filePath),
            output: `Image generated: ${filePath} (${params.model}, ${bytes.length} bytes)${presented ? " — presented in the conversation." : " — presentation snapshot failed; the file is still available, present it with present_file if needed."}`,
            metadata: {
              ...(presented ? { presentation: artifact.value } : {}),
              model: params.model,
              path: filePath,
            },
            attachments: [
              {
                type: "file" as const,
                mime,
                url: pathToFileURL(filePath).href,
                filename: filePath,
              },
            ],
          }
        }).pipe(Effect.orDie),
    }
  }),
)
