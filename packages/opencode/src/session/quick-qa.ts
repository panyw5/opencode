import { Schema } from "effect"
import * as Log from "@opencode-ai/core/util/log"
import { Database, asc, eq, inArray, sql } from "@/storage/db"
import { SessionQuickQATable } from "./quick-qa.sql"
import { SessionTable } from "./session.sql"
import type { SessionID } from "./schema"

const log = Log.create({ service: "session.quick-qa" })

export namespace SessionQuickQA {
  export const Turn = Schema.Struct({
    id: Schema.String,
    role: Schema.Literals(["user", "assistant"]),
    text: Schema.String,
    createdAt: Schema.Number,
  })

  export const Channel = Schema.Struct({
    kind: Schema.optional(Schema.Literals(["acp", "cli"])),
    advisor: Schema.String,
    model: Schema.optional(Schema.String),
    mode: Schema.optional(Schema.String),
  })

  export const Anchor = Schema.Struct({
    sessionID: Schema.String,
    directory: Schema.String,
    turnID: Schema.String,
    role: Schema.Literals(["user", "assistant"]),
    messageID: Schema.optional(Schema.String),
    selectedMarkdown: Schema.String,
    selectedText: Schema.String,
    prefix: Schema.String,
    suffix: Schema.String,
  })

  export const Item = Schema.Struct({
    id: Schema.String,
    anchor: Anchor,
    qaSessionID: Schema.optional(Schema.String),
    qaDirectory: Schema.optional(Schema.String),
    qaChannel: Schema.optional(Channel),
    turns: Schema.Array(Turn),
    createdAt: Schema.Number,
    updatedAt: Schema.Number,
  })
  export type Item = Schema.Schema.Type<typeof Item>

  function fromRow(row: typeof SessionQuickQATable.$inferSelect): Item {
    return {
      id: row.id,
      anchor: {
        sessionID: row.session_id,
        directory: row.directory,
        turnID: row.turn_id,
        role: row.role,
        ...(row.message_id ? { messageID: row.message_id } : {}),
        selectedMarkdown: row.selected_markdown,
        selectedText: row.selected_text,
        prefix: row.prefix,
        suffix: row.suffix,
      },
      ...(row.qa_session_id ? { qaSessionID: row.qa_session_id } : {}),
      ...(row.qa_directory ? { qaDirectory: row.qa_directory } : {}),
      ...(row.qa_channel ? { qaChannel: row.qa_channel } : {}),
      turns: Array.isArray(row.turns) ? row.turns : [],
      createdAt: row.time_created,
      updatedAt: row.time_updated,
    }
  }

  export function list(sessionIDs: readonly string[]): Item[] {
    const ids = Array.from(new Set(sessionIDs.map((id) => id.trim()).filter(Boolean)))
    if (!ids.length) return []
    const rows = Database.use((db) =>
      db
        .select()
        .from(SessionQuickQATable)
        .where(inArray(SessionQuickQATable.session_id, ids as SessionID[]))
        .orderBy(asc(SessionQuickQATable.time_created), asc(SessionQuickQATable.id))
        .all(),
    )
    log.info("list", { sessions: ids.length, count: rows.length })
    return rows.map(fromRow)
  }

  export function upsert(item: Item): Item {
    const now = Date.now()
    const createdAt = Number.isFinite(item.createdAt) ? item.createdAt : now
    const updatedAt = Number.isFinite(item.updatedAt) ? item.updatedAt : now
    const sessionExists = Database.use((db) =>
      db
        .select({ id: SessionTable.id })
        .from(SessionTable)
        .where(eq(SessionTable.id, item.anchor.sessionID as SessionID))
        .get(),
    )
    if (!sessionExists) {
      log.warn("upsert skipped: session not found", { id: item.id, sessionID: item.anchor.sessionID })
      return { ...item, createdAt, updatedAt }
    }
    Database.use((db) =>
      db
        .insert(SessionQuickQATable)
        .values({
          id: item.id,
          session_id: item.anchor.sessionID as SessionID,
          directory: item.anchor.directory ?? "",
          turn_id: item.anchor.turnID,
          role: item.anchor.role,
          message_id: item.anchor.messageID ?? null,
          selected_markdown: item.anchor.selectedMarkdown ?? "",
          selected_text: item.anchor.selectedText ?? "",
          prefix: item.anchor.prefix ?? "",
          suffix: item.anchor.suffix ?? "",
          qa_session_id: item.qaSessionID ?? null,
          qa_directory: item.qaDirectory ?? null,
          qa_channel: item.qaChannel ?? null,
          turns: [...item.turns],
          time_created: createdAt,
          time_updated: updatedAt,
        })
        .onConflictDoUpdate({
          target: SessionQuickQATable.id,
          set: {
            directory: sql`excluded.directory`,
            turn_id: sql`excluded.turn_id`,
            role: sql`excluded.role`,
            message_id: sql`excluded.message_id`,
            selected_markdown: sql`excluded.selected_markdown`,
            selected_text: sql`excluded.selected_text`,
            prefix: sql`excluded.prefix`,
            suffix: sql`excluded.suffix`,
            qa_session_id: sql`excluded.qa_session_id`,
            qa_directory: sql`excluded.qa_directory`,
            qa_channel: sql`excluded.qa_channel`,
            turns: sql`excluded.turns`,
            time_updated: sql`excluded.time_updated`,
          },
          setWhere: sql`excluded.time_updated >= ${SessionQuickQATable.time_updated}`,
        })
        .run(),
    )
    const saved = Database.use((db) =>
      db.select().from(SessionQuickQATable).where(eq(SessionQuickQATable.id, item.id)).get(),
    )
    log.info("upsert", { id: item.id, sessionID: item.anchor.sessionID, turns: item.turns.length })
    return saved ? fromRow(saved) : { ...item, createdAt, updatedAt }
  }

  export function remove(id: string): boolean {
    const existing = Database.use((db) =>
      db.select({ id: SessionQuickQATable.id }).from(SessionQuickQATable).where(eq(SessionQuickQATable.id, id)).get(),
    )
    if (!existing) return false
    Database.use((db) => db.delete(SessionQuickQATable).where(eq(SessionQuickQATable.id, id)).run())
    log.info("remove", { id })
    return true
  }
}
