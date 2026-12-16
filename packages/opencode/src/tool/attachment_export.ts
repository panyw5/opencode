import { Effect, Schema } from "effect"
import * as Log from "@opencode-ai/core/util/log"
import { MessageV2 } from "@/session/message-v2"
import { Session } from "@/session/session"
import { MessageID } from "@/session/schema"
import * as Tool from "./tool"
import DESCRIPTION from "./attachment_export.txt"
import { AttachmentExport } from "./attachment-export"

const log = Log.create({ service: "tool.attachment_export" })
const MAX_LISTED_PARTS = 50
const PART_ID = /^prt_[0-9A-Za-z]{1,64}$/
const PNG_DATA_URL_PREFIX = /^data:image\/png;base64,/i
const TEMPORARY_NOTE =
  "Later exports clean up copies whose last export was over one hour ago; reusing a copy through this tool refreshes that window. Normal server exit cleans up copies. After a crash, copies may remain until OS or manual cleanup. Save edited results elsewhere."

const Parameters = Schema.Struct({
  action: Schema.Literals(["list", "export"]).annotate({
    description: 'Use "list" first, then "export" with one part_id from the list.',
  }),
  part_id: Schema.optional(Schema.String).annotate({
    description: 'Required for "export" and omitted for "list". Use a listed part_id, not a path or URL.',
  }),
})

type Metadata = {
  action: "list" | "export"
  count: number
  parts: Array<{ part_id: string; path?: string; bytes?: number; width?: number; height?: number }>
}

const fail = (message: string) => Effect.die(new Error(message))

/** Resolve the user message that the current assistant turn answers, straight from storage. */
const trustedUserMessage = Effect.fnUntraced(function* (sessions: Session.Interface, ctx: Tool.Context) {
  const session = yield* sessions.get(ctx.sessionID).pipe(Effect.catch(() => Effect.void))
  if (!session) return yield* fail("attachment_export: session not found")
  if (session.parentID) {
    log.info("rejected subagent session", { sessionID: ctx.sessionID })
    return yield* fail("attachment_export is only available in top-level sessions")
  }
  const assistant = yield* MessageV2.get({ sessionID: ctx.sessionID, messageID: ctx.messageID }).pipe(
    Effect.catch(() => Effect.void),
  )
  if (!assistant || assistant.info.role !== "assistant" || assistant.info.sessionID !== ctx.sessionID) {
    log.info("rejected: no trusted assistant message", { sessionID: ctx.sessionID, messageID: ctx.messageID })
    return yield* fail("attachment_export: the current turn has no trusted assistant message")
  }
  const user = yield* MessageV2.get({
    sessionID: ctx.sessionID,
    messageID: MessageID.make(assistant.info.parentID),
  }).pipe(Effect.catch(() => Effect.void))
  if (!user || user.info.role !== "user" || user.info.sessionID !== ctx.sessionID) {
    log.info("rejected: no trusted parent user message", { sessionID: ctx.sessionID, messageID: ctx.messageID })
    return yield* fail("attachment_export: the current turn has no trusted user message")
  }
  const files = user.parts.filter(
    (part): part is MessageV2.FilePart =>
      part.type === "file" && part.sessionID === ctx.sessionID && part.messageID === user.info.id,
  )
  log.info("trusted user message resolved", {
    sessionID: ctx.sessionID,
    messageID: ctx.messageID,
    userMessageID: user.info.id,
    files: files.length,
  })
  return { userMessageID: user.info.id, files }
})

export const make = (store: AttachmentExport.Store) =>
  Tool.define(
    "attachment_export",
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      return {
        description: DESCRIPTION,
        parameters: Parameters,
        execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context) =>
          Effect.gen(function* () {
            const { action, part_id } = params
            log.info("attachment_export started", {
              sessionID: ctx.sessionID,
              messageID: ctx.messageID,
              action,
            })
            if (action === "list") {
              if (part_id !== undefined) {
                return yield* fail('attachment_export: part_id is only accepted with action "export"')
              }
              const trusted = yield* trustedUserMessage(sessions, ctx)
              const files = trusted.files.slice(0, MAX_LISTED_PARTS)
              yield* ctx.ask({
                permission: "attachment_export",
                patterns: ["list"],
                always: ["list"],
                metadata: { action, count: files.length },
              })
              const listed = files.map((part) => {
                const candidate =
                  typeof part.mime === "string" &&
                  part.mime.trim().toLowerCase() === "image/png" &&
                  typeof part.url === "string" &&
                  PNG_DATA_URL_PREFIX.test(part.url)
                return {
                  part_id: part.id,
                  name: AttachmentExport.safeStem(part.filename) + (candidate ? ".png" : ""),
                  mime: typeof part.mime === "string" ? part.mime.slice(0, 100) : "unknown",
                  candidate,
                }
              })
              log.info("attachment_export listed", {
                sessionID: ctx.sessionID,
                count: listed.length,
                candidates: listed.filter((item) => item.candidate).length,
              })
              const metadata: Metadata = {
                action,
                count: listed.length,
                parts: listed.map(({ part_id }) => ({ part_id })),
              }
              return {
                title: `${listed.length} attachment${listed.length === 1 ? "" : "s"}`,
                metadata,
                output: JSON.stringify(
                  {
                    attachments: listed,
                    ...(trusted.files.length > MAX_LISTED_PARTS
                      ? { omitted: trusted.files.length - MAX_LISTED_PARTS }
                      : {}),
                  },
                  null,
                  2,
                ),
              }
            }

            if (part_id === undefined) return yield* fail("attachment_export: part_id is required for export")
            if (!PART_ID.test(part_id)) {
              log.info("rejected malformed part id", { sessionID: ctx.sessionID })
              return yield* fail('attachment_export: part_id must be a value reported by action "list"')
            }
            const trusted = yield* trustedUserMessage(sessions, ctx)
            const part = trusted.files.find((part) => part.id === part_id)
            if (!part) {
              log.info("rejected part outside trusted message", { sessionID: ctx.sessionID })
              return yield* fail("attachment_export: part_id must belong to the user message that started this turn")
            }

            yield* ctx.ask({
              permission: "attachment_export",
              patterns: [`export:${part_id}`],
              always: ["export:*"],
              metadata: { action, part_id },
            })

            const decoded = yield* Effect.try({
              try: () => AttachmentExport.decodePngDataUrl(part),
              catch: (error) => {
                const code = error instanceof AttachmentExport.InvalidAttachmentError ? error.code : "invalid"
                log.info("rejected non-exportable part", { sessionID: ctx.sessionID, code })
                return new Error(`attachment_export: not exportable: ${part_id} (${code})`)
              },
            }).pipe(Effect.orDie)
            const file = yield* store
              .write({
                bytes: decoded.bytes,
                stem: AttachmentExport.safeStem(part.filename),
                key: JSON.stringify([ctx.sessionID, trusted.userMessageID, part.id, decoded.sha256]),
              })
              .pipe(Effect.orDie)
            const { path, bytes } = file
            const { width, height, sha256 } = decoded
            log.info("attachment_export completed", {
              sessionID: ctx.sessionID,
              messageID: ctx.messageID,
              bytes,
            })
            const metadata: Metadata = {
              action,
              count: 1,
              parts: [{ part_id, path, bytes, width, height }],
            }
            return {
              title: "Exported 1 attachment",
              metadata,
              output: JSON.stringify(
                {
                   exports: [{ part_id, path, mime: "image/png", bytes, width, height, sha256 }],
                  note: TEMPORARY_NOTE,
                },
                null,
                2,
              ),
            }
          }),
      }
    }),
  )

export const AttachmentExportTool = make(AttachmentExport.makeStore())
