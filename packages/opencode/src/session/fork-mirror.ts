import { Schema } from "effect"
import { SessionMessage } from "@opencode-ai/core/session-message"
import { Database } from "@/storage/db"
import { SessionMessageTable } from "./session.sql"
import type { SessionID } from "./schema"
import type { MessageV2 } from "./message-v2"

// Rebuild from the authoritative copied legacy prefix, not by guessing which
// unrelated v2 IDs/timestamps correspond to a historical legacy boundary.
export function mirror(sessionID: SessionID, messages: MessageV2.WithParts[]) {
  const ids = new Map(messages.map((m) => [m.info.id, SessionMessage.ID.create()]))
  const rows = messages.flatMap((m) => {
    const id = ids.get(m.info.id)!
    const parentID = m.info.role === "assistant" ? m.info.parentID : undefined
    const compaction = messages.find((x) => x.info.id === parentID)?.parts.find((p) => p.type === "compaction")
    const common = { id, metadata: { historical: true, legacyMessageID: m.info.id }, time: m.info.time }
    const data =
      m.info.role === "user"
        ? {
            ...common,
            type: "user",
            text: m.parts.flatMap((p) => (p.type === "text" && !p.synthetic && !p.ignored ? [p.text] : [])).join("\n"),
            files: m.parts
              .filter((p) => p.type === "file")
              .map((p) => ({ uri: p.url, mime: p.mime, name: p.filename })),
            agents: [],
            references: [],
          }
        : {
            ...common,
            type: m.info.summary ? "compaction" : "assistant",
            ...(m.info.summary
              ? {
                  reason: compaction?.type === "compaction" && !compaction.auto ? "manual" : "auto",
                  ...(compaction?.type === "compaction" && compaction.tail_start_id
                    ? { include: ids.get(compaction.tail_start_id) }
                    : {}),
                  summary: m.parts
                    .filter((p) => p.type === "text")
                    .map((p) => p.text)
                    .join("\n"),
                }
              : {
                  agent: m.info.agent,
                  model: { id: m.info.modelID, providerID: m.info.providerID, variant: m.info.variant ?? "default" },
                  finish: m.info.finish,
                  ...(m.info.error ? { error: { type: "unknown", message: JSON.stringify(m.info.error) } } : {}),
                  content: m.parts.flatMap((p): unknown[] => {
                    if (p.type === "text") return [{ type: "text", text: p.text }]
                    if (p.type === "reasoning") return [{ type: "reasoning", id: p.id, text: p.text }]
                    if (p.type !== "tool" || (p.state.status !== "completed" && p.state.status !== "error")) return []
                    return [
                      {
                        type: "tool",
                        id: p.callID,
                        name: p.tool,
                        time: { created: p.state.time.start, completed: p.state.time.end },
                        state:
                          p.state.status === "completed"
                            ? {
                                status: "completed",
                                input: p.state.input,
                                structured: {},
                                content: [{ type: "text", text: p.state.output }],
                              }
                            : {
                                status: "error",
                                input: p.state.input,
                                structured: {},
                                content: [],
                                error: { type: "unknown", message: p.state.error },
                              },
                      },
                    ]
                  }),
                  cost: 0,
                  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
                }),
          }
    Schema.decodeUnknownSync(SessionMessage.Message)(JSON.parse(JSON.stringify(data)))
    const { id: _, type, ...rest } = data
    const primary = {
      id,
      session_id: sessionID,
      type: type as SessionMessage.Type,
      time_created: m.info.time.created,
      data: rest as typeof SessionMessageTable.$inferInsert.data,
    }
    const synthetic = m.parts.flatMap((p) =>
      p.type === "text" && p.synthetic
        ? [
            {
              id: SessionMessage.ID.create(),
              session_id: sessionID,
              type: "synthetic" as const,
              time_created: m.info.time.created,
              data: {
                sessionID,
                text: p.text,
                time: { created: m.info.time.created },
                metadata: { historical: true, legacyPartID: p.id },
              },
            },
          ]
        : [],
    )
    return [primary, ...synthetic]
  })
  Database.use((db) => {
    for (const [seq, row] of rows.entries())
      db.insert(SessionMessageTable)
        .values({ ...row, seq })
        .run()
  })
}
