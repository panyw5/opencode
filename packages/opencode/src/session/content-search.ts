import { Effect } from "effect"
import * as Log from "@opencode-ai/core/util/log"
import { and, desc, lt, sql } from "drizzle-orm"
import { Database, type TxOrDb } from "@/storage/db"
import { PartTable } from "./session.sql"
import { SessionContentSearchProgressTable } from "./content-search.sql"
import {
  buildHighlightedSnippet,
  buildQueryPlan,
  cjkSearchPairs,
  createMessageMatcher,
  foldIndexText,
  normalizeReadableText,
  type MatchRange,
  type QueryPlan,
} from "./content-search-text"
import type { MessageV2 } from "./message-v2"
import type { PartID } from "./schema"

const pageSize = 500
const defaultLimit = 30
const maxLimit = 100
const TRIGRAM_CANDIDATE_LIMIT = 5_000
const CJK_CANDIDATE_LIMIT = 8_000
const SCAN_CANDIDATE_LIMIT = 10_000
const TITLE_CANDIDATE_LIMIT = 2_000
const MAX_CANDIDATE_ROWS = 2_000
const MAX_MATCHES_PER_SESSION = 20
const USER_ROLE_BOOST = 1.18
const CHILD_SESSION_PENALTY = 0.72
const TITLE_MATCH_BONUS = 0.55
const TITLE_ONLY_WEIGHT = 1.65
const RECENCY_HALF_LIFE_DAYS = 7
const RECENCY_MAX_BONUS = 1.8
const MS_PER_DAY = 86_400_000

const log = Log.create({ service: "session.content-search" })

export const SearchSort = ["relevance", "recent", "created"] as const
export type SearchSort = (typeof SearchSort)[number]

export type SearchMatchSource = "title" | "content"

export type SearchResultMatch = {
  messageID: string
  partID: string
  snippet: string
  time: number
  created?: number
  role?: string
}

export type SearchResult = {
  sessionID: string
  messageID: string
  partID: string
  projectID: string
  directory: string
  sessionTitle: string
  snippet: string
  time: number
  created?: number
  role?: string
  hits?: number
  matchSource?: SearchMatchSource
  channelKind?: string
  channelAdvisor?: string
  matches?: SearchResultMatch[]
}

export type SearchResponse = {
  results: SearchResult[]
  nextCursor?: number
  nextOffset?: number
  total?: number
  index: IndexStatus
}

export const IndexState = ["disabled", "running", "paused", "complete"] as const
export type IndexState = (typeof IndexState)[number]
export type IndexStatus = {
  enabled: boolean
  state: IndexState
  indexed: number
  total: number
  complete: boolean
  known: boolean
}
type IndexProgress = IndexStatus & { cursor?: PartID; generation: number }
type BackfillPart = {
  id: PartID
  messageID: string
  sessionID: string
  data: (typeof PartTable.$inferSelect)["data"]
}
type ProgressRow = typeof SessionContentSearchProgressTable.$inferSelect

type DocRow = {
  rowID: number
  partID: string
  hasCjk: number
}

type CandidateRow = {
  rowID: number
  partID: string
  messageID: string
  sessionID: string
  parentID: string | null
  projectID: string
  directory: string
  sessionTitle: string
  text: string
  time: number
  created: number
  partTime: number
  role: string | null
  channelKind: string | null
  channelAdvisor: string | null
}

type TitleCandidateRow = {
  sessionID: string
  parentID: string | null
  projectID: string
  directory: string
  sessionTitle: string
  time: number
  created: number
  channelKind: string | null
  channelAdvisor: string | null
}

function searchableText(part: MessageV2.Part | (typeof PartTable.$inferSelect)["data"]) {
  if (part.type !== "text") return
  const text = part as MessageV2.TextPart
  if (text.synthetic || text.ignored || !text.text.trim()) return
  return text.text
}

function isSearchablePart() {
  return sql`json_extract(${PartTable.data}, '$.type') = 'text'
    AND COALESCE(json_extract(${PartTable.data}, '$.synthetic'), 0) = 0
    AND COALESCE(json_extract(${PartTable.data}, '$.ignored'), 0) = 0
    AND trim(COALESCE(json_extract(${PartTable.data}, '$.text'), '')) != ''`
}

// Expensive full-table JSON scan — only call from enable/rebuild control paths.
function countSearchableParts(db: TxOrDb) {
  return (
    db
      .select({ count: sql<number>`count(*)` })
      .from(PartTable)
      .where(isSearchablePart())
      .get()?.count ?? 0
  )
}

function readProgressRow(db: TxOrDb) {
  return db
    .select()
    .from(SessionContentSearchProgressTable)
    .where(sql`${SessionContentSearchProgressTable.id} = 1`)
    .get()
}

function toStatus(row?: ProgressRow): IndexProgress {
  if (!row || row.enabled !== 1) {
    return { enabled: false, state: "disabled", indexed: 0, total: 0, complete: false, known: false, generation: 0 }
  }
  const state = IndexState.includes(row.state as IndexState) ? (row.state as IndexState) : "disabled"
  const complete = row.complete === 1 || state === "complete"
  return {
    enabled: true,
    state: complete ? "complete" : state,
    indexed: row.indexed,
    total: row.total,
    complete,
    known: true,
    generation: row.generation,
    ...(row.cursor ? { cursor: row.cursor as PartID } : {}),
  }
}

// Cheap single-row read. Never runs full-table counts.
export function progress(db: TxOrDb): IndexProgress {
  return toStatus(readProgressRow(db))
}

const ensuredSchema = new WeakSet<object>()

function ensureSearchTables(db: TxOrDb) {
  const client = (db as { $client?: object }).$client ?? (db as object)
  if (ensuredSchema.has(client)) return
  db.run(sql`
    CREATE TABLE IF NOT EXISTS session_content_search_doc (
      row_id integer PRIMARY KEY AUTOINCREMENT,
      part_id text NOT NULL UNIQUE,
      message_id text NOT NULL,
      session_id text NOT NULL,
      has_cjk integer NOT NULL DEFAULT 0
    )
  `)
  db.run(sql`
    CREATE INDEX IF NOT EXISTS session_content_search_doc_session_idx
    ON session_content_search_doc (session_id)
  `)
  db.run(sql`
    CREATE INDEX IF NOT EXISTS session_content_search_doc_message_idx
    ON session_content_search_doc (message_id)
  `)
  db.run(sql`
    CREATE VIRTUAL TABLE IF NOT EXISTS session_content_fts_trigram USING fts5(
      text,
      content = '',
      contentless_delete = 1,
      tokenize = 'trigram'
    )
  `)
  db.run(sql`
    CREATE VIRTUAL TABLE IF NOT EXISTS session_content_fts_cjk USING fts5(
      text,
      content = '',
      contentless_delete = 1,
      tokenize = 'unicode61'
    )
  `)
  ensuredSchema.add(client)
}

function deleteDocRow(db: TxOrDb, doc: { rowID: number; hasCjk: number }) {
  db.run(sql`DELETE FROM session_content_fts_trigram WHERE rowid = ${doc.rowID}`)
  if (doc.hasCjk === 1) {
    db.run(sql`DELETE FROM session_content_fts_cjk WHERE rowid = ${doc.rowID}`)
  }
  db.run(sql`DELETE FROM session_content_search_doc WHERE row_id = ${doc.rowID}`)
}

function deletePartFromFTS(db: TxOrDb, partID: string): boolean {
  ensureSearchTables(db)
  const doc = db.all(sql`
    SELECT row_id AS rowID, part_id AS partID, has_cjk AS hasCjk
    FROM session_content_search_doc
    WHERE part_id = ${partID}
    LIMIT 1
  `)[0] as DocRow | undefined
  if (!doc) return false
  deleteDocRow(db, doc)
  return true
}

function insertPartIntoFTS(db: TxOrDb, input: { partID: string; messageID: string; sessionID: string; text: string }) {
  ensureSearchTables(db)
  const readable = normalizeReadableText(input.text)
  const folded = foldIndexText(readable)
  const pairs = cjkSearchPairs(readable)
  const hasCjk = pairs !== null ? 1 : 0

  const rowID = (
    db.all(sql`
      INSERT INTO session_content_search_doc (part_id, message_id, session_id, has_cjk)
      VALUES (${input.partID}, ${input.messageID}, ${input.sessionID}, ${hasCjk})
      RETURNING row_id AS rowID
    `)[0] as { rowID: number }
  ).rowID
  db.run(sql`
    INSERT INTO session_content_fts_trigram (rowid, text)
    VALUES (${rowID}, ${folded})
  `)
  if (pairs !== null) {
    db.run(sql`
      INSERT INTO session_content_fts_cjk (rowid, text)
      VALUES (${rowID}, ${pairs})
    `)
  }
}

export function upsert(db: TxOrDb, part: MessageV2.Part) {
  // Only text parts are ever indexed; tool/reasoning/step updates short-circuit.
  if (part.type !== "text") return
  const row = readProgressRow(db)
  if (!row || row.enabled !== 1) return
  const existed = deletePartFromFTS(db, part.id)
  const text = searchableText(part)
  if (!text) {
    if (existed) {
      db.run(sql`
        UPDATE session_content_search_progress
        SET indexed = max(indexed - 1, 0)
        WHERE id = 1 AND enabled = 1
      `)
    }
    return
  }
  insertPartIntoFTS(db, {
    partID: part.id,
    messageID: part.messageID,
    sessionID: part.sessionID,
    text,
  })
  if (!existed) {
    db.run(sql`
      UPDATE session_content_search_progress
      SET indexed = indexed + 1
      WHERE id = 1 AND enabled = 1
    `)
  }
}

// Fresh part IDs cannot have FTS rows, so skip the lookup on insert.
export function insertNew(db: TxOrDb, part: MessageV2.Part) {
  if (part.type !== "text") return
  const row = readProgressRow(db)
  if (!row || row.enabled !== 1) return
  const text = searchableText(part)
  if (!text) return

  insertPartIntoFTS(db, {
    partID: part.id,
    messageID: part.messageID,
    sessionID: part.sessionID,
    text,
  })
  db.run(sql`
    UPDATE session_content_search_progress
    SET indexed = indexed + 1
    WHERE id = 1 AND enabled = 1
  `)
}

export function remove(db: TxOrDb, partID: PartID) {
  const row = readProgressRow(db)
  if (!row || row.enabled !== 1) return
  const existed = deletePartFromFTS(db, partID)
  if (!existed) return
  db.run(sql`
    UPDATE session_content_search_progress
    SET indexed = max(indexed - 1, 0)
    WHERE id = 1 AND enabled = 1
  `)
}

export function enable(db: TxOrDb) {
  ensureSearchTables(db)
  const current = readProgressRow(db)
  const total = current && current.total > 0 ? current.total : countSearchableParts(db)
  db.run(sql`
    INSERT INTO session_content_search_progress (id, enabled, state, indexed, total, complete, generation)
    VALUES (1, 1, 'running', 0, ${total}, 0, 0)
    ON CONFLICT(id) DO UPDATE SET
      enabled = 1,
      state = CASE WHEN session_content_search_progress.complete = 1 THEN 'complete' ELSE 'running' END,
      total = CASE
        WHEN session_content_search_progress.total > 0 THEN session_content_search_progress.total
        ELSE excluded.total
      END
  `)
  return progress(db)
}

/**
 * Enable the global index automatically when the user has never explicitly configured
 * or disabled it (no row in `session_content_search_progress`). Respects an explicit
 * `clear()` (`enabled = 0`) or `pause()`.
 */
export function ensureAutoEnabled(db: TxOrDb) {
  const current = readProgressRow(db)
  if (current) return toStatus(current)
  return enable(db)
}

export function pause(db: TxOrDb) {
  db.run(sql`UPDATE session_content_search_progress SET state = 'paused' WHERE id = 1 AND enabled = 1 AND complete = 0`)
  return progress(db)
}

function clearAllIndexTables(db: TxOrDb) {
  ensureSearchTables(db)
  db.run(sql`INSERT INTO session_content_fts_trigram (session_content_fts_trigram) VALUES ('delete-all')`)
  db.run(sql`INSERT INTO session_content_fts_cjk (session_content_fts_cjk) VALUES ('delete-all')`)
  db.run(sql`DELETE FROM session_content_search_doc`)
}

export function rebuild(db: TxOrDb) {
  const total = countSearchableParts(db)
  clearAllIndexTables(db)
  db.run(sql`
    INSERT INTO session_content_search_progress (id, enabled, state, indexed, total, cursor, complete, generation)
    VALUES (1, 1, 'running', 0, ${total}, NULL, 0, 1)
    ON CONFLICT(id) DO UPDATE SET
      enabled = 1,
      state = 'running',
      indexed = 0,
      total = excluded.total,
      cursor = NULL,
      complete = 0,
      generation = generation + 1
  `)
  return progress(db)
}

export function clear(db: TxOrDb) {
  clearAllIndexTables(db)
  db.run(sql`
    INSERT INTO session_content_search_progress (id, enabled, state, indexed, total, cursor, complete, generation)
    VALUES (1, 0, 'disabled', 0, 0, NULL, 0, 1)
    ON CONFLICT(id) DO UPDATE SET
      enabled = 0,
      state = 'disabled',
      indexed = 0,
      total = 0,
      cursor = NULL,
      complete = 0,
      generation = generation + 1
  `)
  return progress(db)
}

function active(row: ProgressRow | undefined, generation: number) {
  return !!row && row.enabled === 1 && row.state === "running" && row.complete === 0 && row.generation === generation
}

export function writeBackfillBatch(db: TxOrDb, generation: number, parts: BackfillPart[]) {
  const row = readProgressRow(db)
  if (!active(row, generation) || parts.length === 0) return progress(db)

  const started = Date.now()
  ensureSearchTables(db)
  // Look up existing doc rows once per batch via the UNIQUE index on part_id.
  const existing = db.all(sql`
    SELECT row_id AS rowID, part_id AS partID, has_cjk AS hasCjk
    FROM session_content_search_doc
    WHERE part_id IN (${sql.join(
      parts.map((part) => sql`${part.id}`),
      sql`, `,
    )})
  `) as DocRow[]
  const indexed = new Set(existing.map((part) => part.partID))
  log.debug("session-content-search:backfill-lookup-completed", {
    batchSize: parts.length,
    existing: existing.length,
    durationMs: Date.now() - started,
  })
  for (const doc of existing) {
    deleteDocRow(db, doc)
  }

  let added = 0
  for (const part of parts) {
    const text = searchableText(part.data)
    const existed = indexed.has(part.id)
    if (!text) {
      if (existed) added -= 1
      continue
    }
    insertPartIntoFTS(db, {
      partID: part.id,
      messageID: part.messageID,
      sessionID: part.sessionID,
      text,
    })
    if (!existed) added += 1
  }

  const nextCursor = parts.at(-1)?.id
  if (!nextCursor) return progress(db)

  db.run(sql`
    UPDATE session_content_search_progress
    SET
      indexed = max(indexed + ${added}, 0),
      cursor = ${nextCursor}
    WHERE id = 1 AND enabled = 1 AND state = 'running' AND complete = 0 AND generation = ${generation}
  `)
  log.debug("session-content-search:backfill-write-completed", {
    batchSize: parts.length,
    added,
    durationMs: Date.now() - started,
  })
  return progress(db)
}

function completeBackfill(db: TxOrDb, generation: number) {
  db.run(sql`
    UPDATE session_content_search_progress
    SET state = 'complete', complete = 1
    WHERE id = 1 AND enabled = 1 AND state = 'running' AND complete = 0 AND generation = ${generation}
  `)
  return progress(db)
}

export const backfill = Effect.fn("SessionContentSearch.backfill")(function* () {
  let state = yield* Effect.sync(() => Database.use(progress))
  log.info("session-content-search:backfill-started", {
    indexed: state.indexed,
    total: state.total,
    complete: state.complete,
    cursorPresent: state.cursor !== undefined,
  })
  if (!state.enabled || state.complete || state.state === "paused") {
    log.info("session-content-search:backfill-skipped")
    return
  }
  const generation = state.generation
  if (state.total === 0) {
    state = yield* Effect.sync(() =>
      Database.transaction((db) => {
        const total = countSearchableParts(db)
        db.run(sql`
          UPDATE session_content_search_progress
          SET total = ${total}
          WHERE id = 1 AND enabled = 1 AND state = 'running' AND complete = 0 AND generation = ${generation} AND total = 0
        `)
        return progress(db)
      }),
    )
  }

  let batchNumber = 0
  try {
    for (;;) {
      const started = Date.now()
      state = yield* Effect.sync(() => Database.use(progress))
      if (!state.enabled || state.state !== "running" || state.complete || state.generation !== generation) return

      const cursor = state.cursor
      log.debug("session-content-search:backfill-batch-started", { indexed: state.indexed, pageSize })
      // Backfill newest parts first so recent sessions become searchable within the first second.
      const parts = yield* Effect.sync(() =>
        Database.use((db) =>
          db
            .select({
              id: PartTable.id,
              messageID: PartTable.message_id,
              sessionID: PartTable.session_id,
              data: PartTable.data,
            })
            .from(PartTable)
            .where(and(isSearchablePart(), cursor ? lt(PartTable.id, cursor) : undefined))
            .orderBy(desc(PartTable.id))
            .limit(pageSize)
            .all(),
        ),
      )

      if (parts.length === 0) {
        state = yield* Effect.sync(() => Database.transaction((db) => completeBackfill(db, generation)))
        if (!state.complete || state.generation !== generation) return
        log.info("session-content-search:backfill-completed", {
          indexed: state.indexed,
          total: state.total,
          cursorPresent: state.cursor !== undefined,
        })
        return
      }

      state = yield* Effect.sync(() => Database.transaction((db) => writeBackfillBatch(db, generation, parts)))
      if (!state.enabled || state.generation !== generation || state.state !== "running") return
      batchNumber += 1
      if (batchNumber === 1 || batchNumber % 10 === 0) {
        log.info("session-content-search:backfill-progress", {
          batchNumber,
          batchSize: parts.length,
          indexed: state.indexed,
          total: state.total,
          durationMs: Date.now() - started,
        })
      }
      // Yield briefly so live chat writes are not starved.
      yield* Effect.sleep("2 millis")
    }
  } catch (error) {
    log.error("session-content-search:backfill-failed", {
      error: error instanceof Error ? error : String(error),
    })
    throw error
  }
})

export const clearMessage = (db: TxOrDb, messageID: string) => {
  const row = readProgressRow(db)
  if (!row || row.enabled !== 1) return
  ensureSearchTables(db)
  const docs = db.all(sql`
    SELECT row_id AS rowID, part_id AS partID, has_cjk AS hasCjk
    FROM session_content_search_doc
    WHERE message_id = ${messageID}
  `) as DocRow[]
  if (docs.length === 0) return
  for (const doc of docs) {
    deleteDocRow(db, doc)
  }
  db.run(sql`
    UPDATE session_content_search_progress
    SET indexed = max(indexed - ${docs.length}, 0)
    WHERE id = 1 AND enabled = 1
  `)
}

export const clearSession = (db: TxOrDb, sessionID: string) => {
  const row = readProgressRow(db)
  if (!row || row.enabled !== 1) return
  ensureSearchTables(db)
  const docs = db.all(sql`
    SELECT row_id AS rowID, part_id AS partID, has_cjk AS hasCjk
    FROM session_content_search_doc
    WHERE session_id = ${sessionID}
  `) as DocRow[]
  if (docs.length === 0) return
  for (const doc of docs) {
    deleteDocRow(db, doc)
  }
  db.run(sql`
    UPDATE session_content_search_progress
    SET indexed = max(indexed - ${docs.length}, 0)
    WHERE id = 1 AND enabled = 1
  `)
}

function directoryFilterSql(directory: string | null, directories: readonly string[] | null) {
  if (directories && directories.length > 0) {
    return sql`s.directory IN (${sql.join(
      directories.map((dir) => sql`${dir}`),
      sql`, `,
    )})`
  }
  if (directory !== null) {
    return sql`s.directory = ${directory}`
  }
  return sql`1 = 1`
}

function fetchCandidates(
  db: TxOrDb,
  plan: QueryPlan,
  filters: { directory: string | null; directories: readonly string[] | null; archived: number; cursor: number | null },
): CandidateRow[] {
  ensureSearchTables(db)
  const { directory, directories, archived, cursor } = filters
  const dirFilter = directoryFilterSql(directory, directories)

  if (plan.route === "trigram" && plan.trigramMatch) {
    return db.all(sql<CandidateRow>`
      WITH fts_hits AS (
        SELECT rowid
        FROM session_content_fts_trigram
        WHERE session_content_fts_trigram MATCH ${plan.trigramMatch}
        ORDER BY rowid DESC
        LIMIT ${TRIGRAM_CANDIDATE_LIMIT}
      )
      SELECT
        d.row_id AS rowID,
        d.part_id AS partID,
        d.message_id AS messageID,
        d.session_id AS sessionID,
        s.parent_id AS parentID,
        s.project_id AS projectID,
        s.directory AS directory,
        s.title AS sessionTitle,
        COALESCE(json_extract(p.data, '$.text'), '') AS text,
        s.time_updated AS time,
        s.time_created AS created,
        p.time_created AS partTime,
        json_extract(m.data, '$.role') AS role,
        json_extract(s.metadata, '$.channel.kind') AS channelKind,
        json_extract(s.metadata, '$.channel.advisor') AS channelAdvisor
      FROM fts_hits
      JOIN session_content_search_doc d ON d.row_id = fts_hits.rowid
      JOIN part p ON p.id = d.part_id
      JOIN message m ON m.id = d.message_id
      JOIN session s ON s.id = d.session_id
      WHERE ${dirFilter}
        AND (${archived} = 1 OR s.time_archived IS NULL)
        AND (${cursor} IS NULL OR s.time_updated < ${cursor})
      ORDER BY fts_hits.rowid DESC
      LIMIT ${MAX_CANDIDATE_ROWS}
    `) as CandidateRow[]
  }

  if (plan.route === "cjk" && plan.cjkMatch) {
    return db.all(sql<CandidateRow>`
      WITH fts_hits AS (
        SELECT rowid
        FROM session_content_fts_cjk
        WHERE session_content_fts_cjk MATCH ${plan.cjkMatch}
        ORDER BY rowid DESC
        LIMIT ${CJK_CANDIDATE_LIMIT}
      )
      SELECT
        d.row_id AS rowID,
        d.part_id AS partID,
        d.message_id AS messageID,
        d.session_id AS sessionID,
        s.parent_id AS parentID,
        s.project_id AS projectID,
        s.directory AS directory,
        s.title AS sessionTitle,
        COALESCE(json_extract(p.data, '$.text'), '') AS text,
        s.time_updated AS time,
        s.time_created AS created,
        p.time_created AS partTime,
        json_extract(m.data, '$.role') AS role,
        json_extract(s.metadata, '$.channel.kind') AS channelKind,
        json_extract(s.metadata, '$.channel.advisor') AS channelAdvisor
      FROM fts_hits
      JOIN session_content_search_doc d ON d.row_id = fts_hits.rowid
      JOIN part p ON p.id = d.part_id
      JOIN message m ON m.id = d.message_id
      JOIN session s ON s.id = d.session_id
      WHERE ${dirFilter}
        AND (${archived} = 1 OR s.time_archived IS NULL)
        AND (${cursor} IS NULL OR s.time_updated < ${cursor})
      ORDER BY fts_hits.rowid DESC
      LIMIT ${MAX_CANDIDATE_ROWS}
    `) as CandidateRow[]
  }

  // Bounded recent scan for very short (1-2 char non-CJK or 1-char CJK) queries.
  const firstNeedle = plan.sqlSubstrings[0] ?? ""
  return db.all(sql<CandidateRow>`
    WITH recent_docs AS (
      SELECT row_id, part_id, message_id, session_id
      FROM session_content_search_doc
      ORDER BY row_id DESC
      LIMIT ${SCAN_CANDIDATE_LIMIT}
    )
    SELECT
      d.row_id AS rowID,
      d.part_id AS partID,
      d.message_id AS messageID,
      d.session_id AS sessionID,
      s.parent_id AS parentID,
      s.project_id AS projectID,
      s.directory AS directory,
      s.title AS sessionTitle,
      COALESCE(json_extract(p.data, '$.text'), '') AS text,
      s.time_updated AS time,
      s.time_created AS created,
      p.time_created AS partTime,
      json_extract(m.data, '$.role') AS role,
      json_extract(s.metadata, '$.channel.kind') AS channelKind,
      json_extract(s.metadata, '$.channel.advisor') AS channelAdvisor
    FROM recent_docs d
    JOIN part p ON p.id = d.part_id
    JOIN message m ON m.id = d.message_id
    JOIN session s ON s.id = d.session_id
    WHERE ${dirFilter}
      AND (${archived} = 1 OR s.time_archived IS NULL)
      AND (${cursor} IS NULL OR s.time_updated < ${cursor})
      AND instr(lower(COALESCE(json_extract(p.data, '$.text'), '')), ${firstNeedle}) > 0
    ORDER BY d.row_id DESC
    LIMIT ${MAX_CANDIDATE_ROWS}
  `) as CandidateRow[]
}

function fetchTitleCandidates(
  db: TxOrDb,
  filters: { directory: string | null; directories: readonly string[] | null; archived: number; cursor: number | null },
): TitleCandidateRow[] {
  const { directory, directories, archived, cursor } = filters
  const dirFilter = directoryFilterSql(directory, directories)
  return db.all(sql<TitleCandidateRow>`
    SELECT
      s.id AS sessionID,
      s.parent_id AS parentID,
      s.project_id AS projectID,
      s.directory AS directory,
      s.title AS sessionTitle,
      s.time_updated AS time,
      s.time_created AS created,
      json_extract(s.metadata, '$.channel.kind') AS channelKind,
      json_extract(s.metadata, '$.channel.advisor') AS channelAdvisor
    FROM session s
    WHERE trim(COALESCE(s.title, '')) != ''
      AND ${dirFilter}
      AND (${archived} = 1 OR s.time_archived IS NULL)
      AND (${cursor} IS NULL OR s.time_updated < ${cursor})
    ORDER BY s.time_updated DESC
    LIMIT ${TITLE_CANDIDATE_LIMIT}
  `) as TitleCandidateRow[]
}

export function search(input: {
  query: string
  directory?: string
  directories?: readonly string[]
  archived?: boolean
  limit?: number
  cursor?: number
  offset?: number
  sort?: SearchSort
}): SearchResponse {
  const started = Date.now()
  const plan = buildQueryPlan(input.query)
  const limit = Math.min(Math.max(input.limit ?? defaultLimit, 1), maxLimit)
  const offset = Math.max(0, Math.floor(input.offset ?? 0))
  const sort: SearchSort = input.sort === "recent" ? "recent" : input.sort === "created" ? "created" : "relevance"
  try {
    // Single-row progress read only — never recompute totals on the hot path.
    const status = Database.use(progress)
    if (!plan || !status.enabled) {
      return { results: [], total: 0, index: status }
    }
    if (input.directories && input.directories.length === 0) {
      return { results: [], total: 0, index: status }
    }

    const filters = {
      directory: input.directory ?? null,
      directories: input.directories ?? null,
      archived: input.archived ? 1 : 0,
      cursor: input.cursor ?? null,
    }
    const ftsStarted = Date.now()
    const { candidates, titleCandidates } = Database.use((db) => ({
      candidates: fetchCandidates(db, plan, filters),
      titleCandidates: fetchTitleCandidates(db, filters),
    }))
    const ftsDurationMs = Date.now() - ftsStarted

    const matcher = createMessageMatcher(plan)
    type SessionMatchEntry = {
      messageID: string
      partID: string
      readable: string
      offset: number
      ranges: MatchRange[]
      time: number
      role: string | null
    }
    type SessionBest = {
      row: CandidateRow
      readable: string
      quality: number
      offset: number
      ranges: MatchRange[]
      hits: number
      matches: SessionMatchEntry[]
    }
    const bestBySession = new Map<string, SessionBest>()

    for (const row of candidates) {
      if (!row.text) continue
      const readable = normalizeReadableText(row.text)
      const match = matcher(readable)
      if (!match) continue

      const matchEntry: SessionMatchEntry = {
        messageID: row.messageID,
        partID: row.partID,
        readable,
        offset: match.offset,
        ranges: match.ranges,
        time: row.partTime,
        role: row.role,
      }
      const existing = bestBySession.get(row.sessionID)
      if (!existing) {
        bestBySession.set(row.sessionID, {
          row,
          readable,
          quality: match.quality,
          offset: match.offset,
          ranges: match.ranges,
          hits: 1,
          matches: [matchEntry],
        })
      } else {
        existing.hits += 1
        if (existing.matches.length < MAX_MATCHES_PER_SESSION) {
          existing.matches.push(matchEntry)
        }
        if (match.quality > existing.quality) {
          existing.row = row
          existing.readable = readable
          existing.quality = match.quality
          existing.offset = match.offset
          existing.ranges = match.ranges
        } else if (match.quality === existing.quality) {
          const hitIsUser = row.role === "user"
          const currentIsUser = existing.row.role === "user"
          if ((hitIsUser && !currentIsUser) || (hitIsUser === currentIsUser && row.partTime > existing.row.partTime)) {
            existing.row = row
            existing.readable = readable
            existing.offset = match.offset
            existing.ranges = match.ranges
          }
        }
      }
    }

    const now = Date.now()
    type RankedResult = {
      score: number
      time: number
      created: number
      result: SearchResult
    }

    const contentRanked: RankedResult[] = Array.from(bestBySession.values())
      .map((entry) => {
        const titleMatched = entry.row.sessionTitle
          ? matcher(normalizeReadableText(entry.row.sessionTitle)) !== null
          : false
        const hitsWeight = 1 + Math.log2(1 + entry.hits)
        const roleBoost = entry.row.role === "user" ? USER_ROLE_BOOST : 1.0
        const childPenalty = entry.row.parentID ? CHILD_SESSION_PENALTY : 1.0
        const ageDays = Math.max(0, (now - entry.row.time) / MS_PER_DAY)
        const recencyBonus = RECENCY_MAX_BONUS / (1 + ageDays / RECENCY_HALF_LIFE_DAYS)
        const score =
          entry.quality * hitsWeight * roleBoost * childPenalty + (titleMatched ? TITLE_MATCH_BONUS : 0) + recencyBonus
        return {
          score,
          time: entry.row.time,
          created: entry.row.created,
          result: {
            sessionID: entry.row.sessionID,
            messageID: entry.row.messageID,
            partID: entry.row.partID,
            projectID: entry.row.projectID,
            directory: entry.row.directory,
            sessionTitle: entry.row.sessionTitle,
            snippet: buildHighlightedSnippet(entry.readable, entry.offset, entry.ranges),
            time: entry.row.time,
            created: entry.row.created,
            ...(entry.row.role ? { role: entry.row.role } : {}),
            hits: entry.hits,
            matchSource: "content" as const,
            ...(entry.row.channelKind ? { channelKind: entry.row.channelKind } : {}),
            ...(entry.row.channelAdvisor ? { channelAdvisor: entry.row.channelAdvisor } : {}),
            ...(entry.matches.length > 1
              ? (() => {
                  const seenSnippets = new Set<string>()
                  const deduped: SearchResultMatch[] = []
                  for (const item of entry.matches.slice().sort((a, b) => b.time - a.time)) {
                    const snippet = buildHighlightedSnippet(item.readable, item.offset, item.ranges)
                    const key = `${item.role ?? ""}\u0000${snippet}`
                    if (seenSnippets.has(key)) continue
                    seenSnippets.add(key)
                    deduped.push({
                      messageID: item.messageID,
                      partID: item.partID,
                      snippet,
                      time: item.time,
                      ...(item.role ? { role: item.role } : {}),
                    })
                  }
                  return deduped.length > 1 ? { matches: deduped } : {}
                })()
              : {}),
          },
        }
      })
      .sort((a, b) => b.score - a.score || b.time - a.time)

    const titleOnlyRanked: RankedResult[] = []
    for (const row of titleCandidates) {
      if (bestBySession.has(row.sessionID)) continue
      const readableTitle = normalizeReadableText(row.sessionTitle)
      const titleMatch = matcher(readableTitle)
      if (!titleMatch) continue
      const childPenalty = row.parentID ? CHILD_SESSION_PENALTY : 1.0
      const ageDays = Math.max(0, (now - row.time) / MS_PER_DAY)
      const recencyBonus = RECENCY_MAX_BONUS / (1 + ageDays / RECENCY_HALF_LIFE_DAYS)
      titleOnlyRanked.push({
        score: titleMatch.quality * TITLE_ONLY_WEIGHT * childPenalty + recencyBonus,
        time: row.time,
        created: row.created,
        result: {
          sessionID: row.sessionID,
          messageID: "",
          partID: "",
          projectID: row.projectID,
          directory: row.directory,
          sessionTitle: row.sessionTitle,
          snippet: buildHighlightedSnippet(readableTitle, titleMatch.offset, titleMatch.ranges),
          time: row.time,
          created: row.created,
          matchSource: "title",
          ...(row.channelKind ? { channelKind: row.channelKind } : {}),
          ...(row.channelAdvisor ? { channelAdvisor: row.channelAdvisor } : {}),
        },
      })
    }
    titleOnlyRanked.sort((a, b) => b.score - a.score || b.time - a.time)

    let combined: RankedResult[]
    if (sort === "recent") {
      combined = [...contentRanked, ...titleOnlyRanked].sort((a, b) => b.time - a.time || b.score - a.score)
    } else if (sort === "created") {
      combined = [...contentRanked, ...titleOnlyRanked].sort((a, b) => b.created - a.created || b.score - a.score)
    } else {
      // Merge ranked title-only and content hits while reserving at least 1/3 of slots
      // on the first page for content matches so broad titles cannot crowd out strong message hits.
      const windowSize = Math.max(limit + offset, limit)
      const reservedContentSlots = Math.min(contentRanked.length, Math.max(1, Math.floor(windowSize / 3)))
      const maxTitleOnlySlots = Math.max(0, windowSize - reservedContentSlots)
      combined = [...contentRanked, ...titleOnlyRanked.slice(0, maxTitleOnlySlots)].sort(
        (a, b) => b.score - a.score || b.time - a.time,
      )
    }
    const totalMatched = combined.length
    const page = combined.slice(offset, offset + limit).map((item) => item.result)
    const nextOffset = offset + page.length < totalMatched ? offset + page.length : undefined

    log.info("session-content-search:complete", {
      route: plan.route,
      sort,
      offset,
      limit,
      ftsDurationMs,
      totalDurationMs: Date.now() - started,
      candidateCount: candidates.length,
      sessionCount: bestBySession.size,
      titleOnlyCount: titleOnlyRanked.length,
      totalMatched,
      resultCount: page.length,
      nextOffset,
    })

    return {
      results: page,
      total: totalMatched,
      ...(nextOffset !== undefined ? { nextOffset } : {}),
      ...(nextOffset !== undefined && page.length > 0 ? { nextCursor: page.at(-1)!.time } : {}),
      index: status,
    }
  } catch (error) {
    log.error("session-content-search:error", {
      durationMs: Date.now() - started,
      error: error instanceof Error ? error : String(error),
    })
    throw error
  }
}

export * as SessionContentSearch from "./content-search"
