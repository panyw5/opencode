import { Effect, Schema } from "effect"
import { HttpClient, HttpClientRequest } from "effect/unstable/http"
import { Parser } from "htmlparser2"
import * as Tool from "./tool"
import TurndownService from "turndown"
import DESCRIPTION from "./webfetch.txt"
import { isImageAttachment } from "@/util/media"
import { abortable, assertSize, readStreamBytes, SizeLimitError } from "@/util/file-bounds"
import * as Log from "@opencode-ai/core/util/log"

const MAX_RESPONSE_SIZE = 5 * 1024 * 1024 // 5MB
const DEFAULT_TIMEOUT = 30 * 1000 // 30 seconds
const MAX_TIMEOUT = 120 * 1000 // 2 minutes
const MAX_MARKDOWN_HTML_BYTES = 1024 * 1024
const log = Log.create({ service: "tool.webfetch" })

export const Parameters = Schema.Struct({
  url: Schema.String.annotate({ description: "The URL to fetch content from" }),
  format: Schema.Literals(["text", "markdown", "html"])
    .annotate({
      description: "The format to return the content in (text, markdown, or html). Defaults to markdown.",
      default: "markdown",
    })
    .pipe(Schema.optional, Schema.withDecodingDefault(Effect.succeed("markdown" as const))),
  timeout: Schema.optional(Schema.Number).annotate({ description: "Optional timeout in seconds (max 120)" }),
})

export const WebFetchTool = Tool.define(
  "webfetch",
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient
    const httpOk = HttpClient.withScope(HttpClient.filterStatusOk(http))

    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context) =>
        Effect.gen(function* () {
          if (!params.url.startsWith("http://") && !params.url.startsWith("https://")) {
            throw new Error("URL must start with http:// or https://")
          }

          yield* ctx.ask({
            permission: "webfetch",
            patterns: [params.url],
            always: ["*"],
            metadata: {
              url: params.url,
              format: params.format,
              timeout: params.timeout,
            },
          })

          const timeout = Math.min((params.timeout ?? DEFAULT_TIMEOUT / 1000) * 1000, MAX_TIMEOUT)

          // Build Accept header based on requested format with q parameters for fallbacks
          let acceptHeader = "*/*"
          switch (params.format) {
            case "markdown":
              acceptHeader = "text/markdown;q=1.0, text/x-markdown;q=0.9, text/plain;q=0.8, text/html;q=0.7, */*;q=0.1"
              break
            case "text":
              acceptHeader = "text/plain;q=1.0, text/markdown;q=0.9, text/html;q=0.8, */*;q=0.1"
              break
            case "html":
              acceptHeader =
                "text/html;q=1.0, application/xhtml+xml;q=0.9, text/plain;q=0.8, text/markdown;q=0.7, */*;q=0.1"
              break
            default:
              acceptHeader =
                "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8"
          }
          const headers = {
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36",
            Accept: acceptHeader,
            "Accept-Language": "en-US,en;q=0.9",
          }

          const request = HttpClientRequest.get(params.url).pipe(HttpClientRequest.setHeaders(headers))

          const host = new URL(params.url).host
          log.debug("response download starting", { host, timeout, limit: MAX_RESPONSE_SIZE })
          const { bytes, contentType } = yield* abortable(
            Effect.gen(function* () {
              // Retry with honest UA if blocked by Cloudflare bot detection (TLS fingerprint mismatch).
              const response = yield* httpOk.execute(request).pipe(
                Effect.catchIf(
                  (err) =>
                    err.reason._tag === "StatusCodeError" &&
                    err.reason.response.status === 403 &&
                    err.reason.response.headers["cf-mitigated"] === "challenge",
                  () =>
                    httpOk.execute(
                      HttpClientRequest.get(params.url).pipe(
                        HttpClientRequest.setHeaders({ ...headers, "User-Agent": "opencode" }),
                      ),
                    ),
                ),
              )
              const declared = Number(response.headers["content-length"])
              const contentType = response.headers["content-type"] || ""
              log.debug("response headers received", { host, status: response.status, contentType, declared })
              if (declared > MAX_RESPONSE_SIZE) {
                return yield* Effect.fail(new SizeLimitError("Response", MAX_RESPONSE_SIZE, declared))
              }
              const bytes = yield* readStreamBytes(response.stream, { limit: MAX_RESPONSE_SIZE, kind: "Response" })
              return { bytes, contentType }
            }).pipe(
              Effect.scoped,
              Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.die(new Error("Request timed out")) }),
            ),
            ctx.abort,
          )
          log.debug("response download completed", { host, bytes: bytes.length })
          const mime = contentType.split(";")[0]?.trim().toLowerCase() || ""
          const title = `${params.url} (${contentType})`

          if (isImageAttachment(mime)) {
            const base64Content = bytes.toString("base64")
            return {
              title,
              output: "Image fetched successfully",
              metadata: {},
              attachments: [
                {
                  type: "file" as const,
                  mime,
                  url: `data:${mime};base64,${base64Content}`,
                },
              ],
            }
          }

          const content = new TextDecoder().decode(bytes)
          let data: unknown
          if (mime === "application/json" || mime.endsWith("+json")) {
            try {
              data = JSON.parse(content)
            } catch {
              // Invalid JSON remains available as text rather than failing a successful fetch.
            }
          }

          // Handle content based on requested format and actual content type
          switch (params.format) {
            case "markdown":
              if (contentType.includes("text/html")) {
                assertSize(bytes.length, {
                  kind: "HTML source for markdown conversion",
                  limit: MAX_MARKDOWN_HTML_BYTES,
                })
                const markdown = convertHTMLToMarkdown(content)
                return {
                  output: markdown,
                  data,
                  title,
                  metadata: {},
                }
              }
              return { output: content, title, metadata: {}, data }

            case "text":
              if (contentType.includes("text/html")) {
                return { output: extractTextFromHTML(content), title, metadata: {}, data }
              }
              return { output: content, title, metadata: {}, data }

            case "html":
              return { output: content, title, metadata: {}, data }

            default:
              return { output: content, title, metadata: {}, data }
          }
        }).pipe(Effect.orDie),
    }
  }),
)

function extractTextFromHTML(html: string) {
  let text = ""
  let skipDepth = 0

  const parser = new Parser({
    onopentag(name) {
      if (skipDepth > 0 || ["script", "style", "noscript", "iframe", "object", "embed"].includes(name)) {
        skipDepth++
      }
    },
    ontext(input) {
      if (skipDepth === 0) text += input
    },
    onclosetag() {
      if (skipDepth > 0) skipDepth--
    },
  })

  parser.write(html)
  parser.end()

  return text.trim()
}

function convertHTMLToMarkdown(html: string): string {
  let tags = 0
  let depth = 0
  const parser = new Parser({
    onopentag() {
      if (++tags <= 20_000 && ++depth <= 128) return
      log.warn("HTML conversion complexity limit exceeded", { tags, depth })
      throw new Error("HTML too complex to convert to markdown. Request text or html instead.")
    },
    onclosetag() {
      depth--
    },
  })
  parser.end(html)
  const turndownService = new TurndownService({
    headingStyle: "atx",
    hr: "---",
    bulletListMarker: "-",
    codeBlockStyle: "fenced",
    emDelimiter: "*",
  })
  turndownService.remove(["script", "style", "meta", "link"])
  return turndownService.turndown(html)
}
