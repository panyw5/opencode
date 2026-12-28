import { describe, expect, spyOn } from "bun:test"
import { Effect, Layer } from "effect"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Database } from "@/storage/db"
import { Project } from "@/project/project"
import { SessionContentSearch } from "@/session/content-search"
import {
  buildHighlightedSnippet,
  buildQueryPlan,
  cjkSearchPairs,
  createMessageMatcher,
  normalizeReadableText,
} from "@/session/content-search-text"
import { MessageTable, PartTable } from "@/session/session.sql"
import { Session } from "@/session/session"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { sql } from "drizzle-orm"
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core"

const it = testEffect(Layer.mergeAll(Session.defaultLayer, Project.defaultLayer, CrossSpawnSpawner.defaultLayer))

function insertTextPart(input: {
  sessionID: string
  messageID: string
  partID: string
  text: string
  role?: "user" | "assistant"
  timeCreated?: number
}) {
  const timeCreated = input.timeCreated ?? Date.now()
  Database.use((db) => {
    db.insert(MessageTable)
      .values({
        id: input.messageID as (typeof MessageTable.$inferInsert)["id"],
        session_id: input.sessionID as (typeof MessageTable.$inferInsert)["session_id"],
        time_created: timeCreated,
        data: { role: input.role ?? "user" },
      })
      .onConflictDoNothing()
      .run()
    db.insert(PartTable)
      .values({
        id: input.partID as (typeof PartTable.$inferInsert)["id"],
        message_id: input.messageID as (typeof PartTable.$inferInsert)["message_id"],
        session_id: input.sessionID as (typeof PartTable.$inferInsert)["session_id"],
        time_created: timeCreated,
        data: { type: "text", text: input.text },
      })
      .run()
  })
}

describe("session content search text helpers", () => {
  it.live("extracts unique CJK bigrams and skips pure ASCII text", () =>
    Effect.sync(() => {
      expect(cjkSearchPairs("hello world 123")).toBeNull()
      expect(cjkSearchPairs("单")).toBeNull()
      expect(cjkSearchPairs("全局会话搜索")).toBe("全局 局会 会话 话搜 搜索")
      expect(cjkSearchPairs("搜索再搜索")).toBe("搜索 索再 再搜")
    }),
  )

  it.live("routes queries to trigram, cjk, or scan based on token lengths", () =>
    Effect.sync(() => {
      expect(buildQueryPlan("全局搜索")).toMatchObject({
        route: "trigram",
        trigramMatch: '"全局搜索"',
        cjkMatch: null,
      })
      expect(buildQueryPlan("搜索")).toMatchObject({
        route: "cjk",
        trigramMatch: null,
        cjkMatch: '"搜索"',
      })
      expect(buildQueryPlan("搜索 contentSearch")).toMatchObject({
        route: "cjk",
        cjkMatch: '"搜索"',
        sqlSubstrings: ["contentsearch"],
      })
      expect(buildQueryPlan("go")).toMatchObject({
        route: "scan",
        trigramMatch: null,
        cjkMatch: null,
      })
      expect(buildQueryPlan('"global search"')).toMatchObject({
        route: "trigram",
        exact: true,
      })
      expect(buildQueryPlan('"global search"')?.trigramMatch).toContain("NEAR(")
    }),
  )

  it.live("normalizes markdown links and generates grapheme-safe highlighted snippets", () =>
    Effect.sync(() => {
      const readable = normalizeReadableText("请查看 [\\_\\_init\\_\\_.py](file:///repo/__init__.py) 中的**全局搜索**实现 🚀")
      expect(readable).toBe("请查看 __init__.py 中的**全局搜索**实现 🚀")
      const plan = buildQueryPlan("__init__.py")!
      const match = createMessageMatcher(plan)(readable)!
      expect(match).not.toBeNull()
      const snippet = buildHighlightedSnippet(readable, match.offset, match.ranges)
      expect(snippet).toContain("<mark>__init__.py</mark>")
      expect(snippet).not.toContain("**")
      expect(snippet).toContain("全局搜索")
    }),
  )
})

describe("session content search index management", () => {
  it.instance(
    "scans existing doc rows once per batch and replaces them by rowid",
    () =>
      Effect.gen(function* () {
        yield* TestInstance
        Database.transaction((db) => SessionContentSearch.clear(db))
        const session = yield* Session.use.create({ title: "bounded content backfill" })
        const parts = ["a", "b", "c"].map((suffix) => ({
          id: `part_batch_${suffix}` as never,
          messageID: `msg_batch_${suffix}`,
          sessionID: session.id,
          data: { type: "text" as const, text: `searchable ${suffix}` },
        }))
        for (const part of parts) {
          insertTextPart({ sessionID: session.id, messageID: part.messageID, partID: part.id, text: part.data.text })
        }
        const enabled = Database.transaction((db) => SessionContentSearch.enable(db))
        Database.transaction((db) => SessionContentSearch.writeBackfillBatch(db, enabled.generation, parts))

        // Simulate retrying a page that contains already-indexed and now-hidden text.
        const replacement = parts.map((part, index) => ({
          ...part,
          data: { ...part.data, text: `replacement ${index}`, synthetic: index === 1 },
        }))
        Database.transaction((db) => {
          const all = spyOn(db, "all")
          const run = spyOn(db, "run")
          try {
            const next = SessionContentSearch.writeBackfillBatch(db, enabled.generation, replacement)
            expect(next.indexed).toBe(2)
            const dialect = new SQLiteSyncDialect()
            const queries = run.mock.calls.map(([query]) => dialect.sqlToQuery(query as ReturnType<typeof sql>).sql)
            const deletes = queries.filter((query) => query.includes("DELETE FROM session_content_fts_trigram "))
            expect(deletes).toHaveLength(3)
            expect(deletes.every((query) => query.includes("WHERE rowid ="))).toBe(true)
          } finally {
            all.mockRestore()
            run.mockRestore()
          }
        })
        expect(
          Database.use((db) => db.all(sql`SELECT part_id FROM session_content_search_doc ORDER BY part_id`)),
        ).toEqual([{ part_id: parts[0].id }, { part_id: parts[2].id }])
        yield* Session.use.remove(session.id)
        Database.transaction((db) => SessionContentSearch.clear(db))
      }),
    { git: true },
  )

  it.instance(
    "inserts fresh searchable parts without using replacement semantics",
    () =>
      Effect.gen(function* () {
        yield* TestInstance
        const session = yield* Session.use.create({ title: "fresh content search insert" })
        insertTextPart({
          sessionID: session.id,
          messageID: "msg_fresh",
          partID: "part_fresh",
          text: "fresh searchable text",
        })
        Database.transaction((db) => SessionContentSearch.enable(db))

        Database.transaction((db) =>
          SessionContentSearch.insertNew(db, {
            id: "part_fresh" as never,
            messageID: "msg_fresh" as never,
            sessionID: session.id,
            type: "text",
            text: "fresh searchable text",
          }),
        )
        Database.transaction((db) =>
          SessionContentSearch.insertNew(db, {
            id: "part_fresh_hidden" as never,
            messageID: "msg_fresh" as never,
            sessionID: session.id,
            type: "text",
            text: "hidden text",
            synthetic: true,
          }),
        )

        expect(Database.use((db) => db.all(sql`SELECT part_id FROM session_content_search_doc`))).toEqual([
          { part_id: "part_fresh" },
        ])
        expect(Database.use((db) => SessionContentSearch.progress(db))).toMatchObject({ indexed: 1, total: 1 })

        // Updating a non-text part must short-circuit without touching FTS, and
        // updating a mapped text part must delete by rowid via session_content_search_doc.
        Database.transaction((db) => {
          const all = spyOn(db, "all")
          const run = spyOn(db, "run")
          try {
            SessionContentSearch.upsert(db, {
              id: "part_tool" as never,
              messageID: "msg_fresh" as never,
              sessionID: session.id,
              type: "tool",
              callID: "call_1",
              tool: "bash",
              state: { status: "running", input: {}, time: { start: Date.now() } },
            })
            expect(all).toHaveBeenCalledTimes(0)
            expect(run).toHaveBeenCalledTimes(0)

            SessionContentSearch.upsert(db, {
              id: "part_fresh" as never,
              messageID: "msg_fresh" as never,
              sessionID: session.id,
              type: "text",
              text: "updated searchable text",
            })
            const dialect = new SQLiteSyncDialect()
            const allSql = all.mock.calls.map(([query]) => dialect.sqlToQuery(query as ReturnType<typeof sql>).sql)
            expect(allSql.some((query) => query.includes("FROM session_content_fts_trigram "))).toBe(false)
            expect(allSql.some((query) => query.includes("FROM session_content_search_doc"))).toBe(true)
          } finally {
            all.mockRestore()
            run.mockRestore()
          }
        })

        yield* Session.use.remove(session.id)
        Database.transaction((db) => SessionContentSearch.clear(db))
      }),
    { git: true },
  )

  it.instance(
    "is disabled by default and only indexes live text after enablement",
    () =>
      Effect.gen(function* () {
        yield* TestInstance
        const session = yield* Session.use.create({ title: "content search progress" })
        insertTextPart({
          sessionID: session.id,
          messageID: "msg_progress_1",
          partID: "part_progress_1",
          text: "first text",
        })
        insertTextPart({
          sessionID: session.id,
          messageID: "msg_progress_2",
          partID: "part_progress_2",
          text: "second text",
        })

        expect(Database.use((db) => SessionContentSearch.progress(db))).toMatchObject({
          enabled: false,
          state: "disabled",
          known: false,
        })
        SessionContentSearch.upsert(
          Database.use((db) => db),
          {
            id: "part_progress_1" as never,
            messageID: "msg_progress_1" as never,
            sessionID: session.id,
            type: "text",
            text: "first text",
          },
        )
        expect(Database.use((db) => db.all(sql`SELECT * FROM session_content_search_doc`))).toHaveLength(0)
        expect(SessionContentSearch.search({ query: "first" }).results).toEqual([])

        expect(Database.transaction((db) => SessionContentSearch.enable(db))).toMatchObject({
          enabled: true,
          state: "running",
          indexed: 0,
          total: 2,
        })
        yield* SessionContentSearch.backfill()
        expect(Database.use((db) => SessionContentSearch.progress(db))).toMatchObject({
          indexed: 2,
          total: 2,
          complete: true,
          known: true,
        })

        SessionContentSearch.upsert(
          Database.use((db) => db),
          {
            id: "part_live" as never,
            messageID: "msg_live" as never,
            sessionID: session.id,
            type: "text",
            text: "live text",
          },
        )
        // Live inserts bump indexed; total is the baseline from enable/rebuild.
        expect(Database.use((db) => SessionContentSearch.progress(db))).toMatchObject({
          enabled: true,
          complete: true,
          indexed: 3,
          total: 2,
        })
      }),
    { git: true },
  )

  it.instance(
    "pauses, resumes, rebuilds, and clears the persistent index",
    () =>
      Effect.gen(function* () {
        yield* TestInstance
        const session = yield* Session.use.create({ title: "control plane" })
        insertTextPart({
          sessionID: session.id,
          messageID: "msg_control_1",
          partID: "part_control_1",
          text: "alpha",
        })
        insertTextPart({
          sessionID: session.id,
          messageID: "msg_control_2",
          partID: "part_control_2",
          text: "beta",
        })

        const rebuilt = Database.transaction((db) => SessionContentSearch.rebuild(db))
        expect(rebuilt).toMatchObject({
          enabled: true,
          state: "running",
          indexed: 0,
        })
        expect(rebuilt.total).toBeGreaterThanOrEqual(2)
        expect(Database.use((db) => SessionContentSearch.pause(db))).toMatchObject({ enabled: true, state: "paused" })
        yield* SessionContentSearch.backfill()
        expect(Database.use((db) => SessionContentSearch.progress(db))).toMatchObject({
          state: "paused",
          complete: false,
          indexed: 0,
        })

        Database.transaction((db) => SessionContentSearch.enable(db))
        yield* SessionContentSearch.backfill()
        const ready = Database.use((db) => SessionContentSearch.progress(db))
        expect(ready).toMatchObject({
          enabled: true,
          complete: true,
          state: "complete",
          known: true,
        })
        expect(ready.indexed).toBe(ready.total)
        expect(ready.total).toBe(rebuilt.total)
        expect(Database.use((db) => SessionContentSearch.rebuild(db))).toMatchObject({
          enabled: true,
          state: "running",
          indexed: 0,
          total: ready.total,
        })
        expect(Database.use((db) => SessionContentSearch.clear(db))).toMatchObject({
          enabled: false,
          state: "disabled",
          known: false,
        })
        expect(SessionContentSearch.search({ query: "alpha" }).results).toEqual([])
      }),
    { git: true },
  )

  it.instance(
    "rejects batches from a generation replaced by rebuild or clear",
    () =>
      Effect.gen(function* () {
        yield* TestInstance
        const session = yield* Session.use.create({ title: "generation safety" })
        insertTextPart({
          sessionID: session.id,
          messageID: "msg_generation",
          partID: "part_generation",
          text: "generation",
        })
        Database.transaction((db) => SessionContentSearch.enable(db))
        const firstGeneration = Database.use((db) => SessionContentSearch.progress(db).generation)
        const parts = Database.use((db) =>
          db
            .select({
              id: PartTable.id,
              messageID: PartTable.message_id,
              sessionID: PartTable.session_id,
              data: PartTable.data,
            })
            .from(PartTable)
            .all(),
        )

        Database.transaction((db) => SessionContentSearch.rebuild(db))
        Database.transaction((db) => SessionContentSearch.writeBackfillBatch(db, firstGeneration, parts))
        expect(Database.use((db) => db.all(sql`SELECT * FROM session_content_search_doc`))).toHaveLength(0)

        const rebuildGeneration = Database.use((db) => SessionContentSearch.progress(db).generation)
        Database.transaction((db) => SessionContentSearch.clear(db))
        Database.transaction((db) => SessionContentSearch.writeBackfillBatch(db, rebuildGeneration, parts))
        expect(Database.use((db) => db.all(sql`SELECT * FROM session_content_search_doc`))).toHaveLength(0)
        expect(Database.use((db) => SessionContentSearch.progress(db))).toMatchObject({ enabled: false, known: false })
      }),
    { git: true },
  )

  it.instance(
    "supports 2-char CJK, 3+ char CJK, mixed CJK+code substrings, exact phrases, and session dedup ranking",
    () =>
      Effect.gen(function* () {
        yield* TestInstance
        Database.transaction((db) => SessionContentSearch.clear(db))

        const sCjk = yield* Session.use.create({ title: "中文会话搜索优化" })
        const sNoise = yield* Session.use.create({ title: "普通英文对话" })

        // sCjk discusses the topic across multiple messages (both user and assistant).
        insertTextPart({
          sessionID: sCjk.id,
          messageID: "msg_cjk_1",
          partID: "part_cjk_1",
          role: "assistant",
          text: "我们可以通过双索引来优化全局会话搜索和 contentSearch 性能。",
        })
        insertTextPart({
          sessionID: sCjk.id,
          messageID: "msg_cjk_2",
          partID: "part_cjk_2",
          role: "user",
          text: "请帮我排查中文搜索为什么搜不到两个字的词，比如登录和权限。",
        })
        // sNoise mentions "搜索" only once as an assistant passing remark.
        insertTextPart({
          sessionID: sNoise.id,
          messageID: "msg_noise_1",
          partID: "part_noise_1",
          role: "assistant",
          text: "顺便提一下搜索功能。",
        })
        insertTextPart({
          sessionID: sNoise.id,
          messageID: "msg_noise_2",
          partID: "part_noise_2",
          role: "user",
          text: "Here is a global architecture search and also exact global search phrase.",
        })

        Database.transaction((db) => SessionContentSearch.rebuild(db))
        yield* SessionContentSearch.backfill()

        // 1. 2-char CJK search (hits CJK bigram index), deduplicated per session, sCjk ranks above sNoise.
        const twoChar = SessionContentSearch.search({ query: "搜索" })
        expect(twoChar.results.map((r) => r.sessionID)).toEqual([sCjk.id, sNoise.id])
        // User message is preferred as representative hit in sCjk.
        expect(twoChar.results[0]!.partID).toBe("part_cjk_2")
        expect(twoChar.results[0]!.snippet).toContain("<mark>搜索</mark>")

        // 2. 2-char CJK word that only exists in sCjk ("权限").
        const authHit = SessionContentSearch.search({ query: "权限" })
        expect(authHit.results).toHaveLength(1)
        expect(authHit.results[0]!.sessionID).toBe(sCjk.id)
        expect(authHit.results[0]!.snippet).toContain("<mark>权限</mark>")

        // 3. 3+ char CJK substring inside continuous sentence without spaces ("全局会话").
        const fourChar = SessionContentSearch.search({ query: "全局会话" })
        expect(fourChar.results).toHaveLength(1)
        expect(fourChar.results[0]!.sessionID).toBe(sCjk.id)
        expect(fourChar.results[0]!.snippet).toContain("<mark>全局会话</mark>")

        // 4. Mixed CJK + camelCase code substring ("搜索 Search").
        const mixed = SessionContentSearch.search({ query: "搜索 Search" })
        expect(mixed.results).toHaveLength(1)
        expect(mixed.results[0]!.partID).toBe("part_cjk_1")
        expect(mixed.results[0]!.snippet).toContain("<mark>搜索</mark>")
        expect(mixed.results[0]!.snippet).toContain("<mark>Search</mark>")

        // 5. Quoted exact phrase search.
        const phrase = SessionContentSearch.search({ query: '"global search"' })
        expect(phrase.results).toHaveLength(1)
        expect(phrase.results[0]!.sessionID).toBe(sNoise.id)
        expect(SessionContentSearch.search({ query: '"global phrase"' }).results).toHaveLength(0)

        // 6. Very short 2-char Latin query falls back to bounded scan.
        const shortLatin = SessionContentSearch.search({ query: "is" })
        expect(shortLatin.results.length).toBeGreaterThanOrEqual(1)

        // 7. Title-only sessions are included alongside content hits, with matchSource and hits metadata.
        const sTitleOnly = yield* Session.use.create({ title: "专属标题检索实验" })
        insertTextPart({
          sessionID: sTitleOnly.id,
          messageID: "msg_title_only_1",
          partID: "part_title_only_1",
          role: "user",
          text: "这段正文内容完全不包含那个关键词。",
        })
        Database.transaction((db) => SessionContentSearch.rebuild(db))
        yield* SessionContentSearch.backfill()

        const titleOnlyRes = SessionContentSearch.search({ query: "专属标题" })
        expect(titleOnlyRes.results).toHaveLength(1)
        expect(titleOnlyRes.results[0]).toMatchObject({
          sessionID: sTitleOnly.id,
          matchSource: "title",
        })
        expect(titleOnlyRes.results[0]!.snippet).toContain("<mark>专属标题</mark>")

        const contentMeta = SessionContentSearch.search({ query: "搜索" })
        expect(contentMeta.results[0]).toMatchObject({
          sessionID: sCjk.id,
          matchSource: "content",
          role: "user",
          hits: 2,
        })

        yield* Session.use.remove(sTitleOnly.id)
        yield* Session.use.remove(sCjk.id)
        yield* Session.use.remove(sNoise.id)
        Database.transaction((db) => SessionContentSearch.clear(db))
      }),
    { git: true },
  )

  it.instance(
    "auto-enables uninitialized databases while respecting explicit clear()",
    () =>
      Effect.gen(function* () {
        yield* TestInstance
        // Fresh DB has no progress row -> ensureAutoEnabled turns it on.
        Database.use((db) => db.run(sql`DELETE FROM session_content_search_progress`))
        const auto = Database.transaction((db) => SessionContentSearch.ensureAutoEnabled(db))
        expect(auto).toMatchObject({ enabled: true, state: "running" })

        // Explicit clear() writes enabled=0 -> ensureAutoEnabled must respect it.
        Database.transaction((db) => SessionContentSearch.clear(db))
        const afterClear = Database.transaction((db) => SessionContentSearch.ensureAutoEnabled(db))
        expect(afterClear).toMatchObject({ enabled: false, state: "disabled" })
      }),
    { git: true },
  )

  it.instance(
    "supports recent sort, recency boost, child session penalty, and offset pagination",
    () =>
      Effect.gen(function* () {
        yield* TestInstance
        Database.transaction((db) => SessionContentSearch.clear(db))

        const now = Date.now()
        const day = 86_400_000

        const sOld = yield* Session.use.create({ title: "Old discussion" })
        const sRecent = yield* Session.use.create({ title: "Recent ACP-like discussion" })
        const sChild = yield* Session.use.create({ title: "Subagent task", parentID: sOld.id })

        insertTextPart({
          sessionID: sOld.id,
          messageID: "msg_old_1",
          partID: "part_old_1",
          role: "user",
          text: "Springer fiber appears here in an old session.",
        })
        insertTextPart({
          sessionID: sOld.id,
          messageID: "msg_old_2",
          partID: "part_old_2",
          role: "user",
          text: "Second Springer mention in the old session.",
        })
        insertTextPart({
          sessionID: sRecent.id,
          messageID: "msg_recent_1",
          partID: "part_recent_1",
          role: "assistant",
          text: "Assistant explains Springer theory in a recent session.",
        })
        insertTextPart({
          sessionID: sRecent.id,
          messageID: "msg_recent_2",
          partID: "part_recent_2",
          role: "assistant",
          text: "Another Springer explanation in the recent session.",
        })
        insertTextPart({
          sessionID: sChild.id,
          messageID: "msg_child_1",
          partID: "part_child_1",
          role: "user",
          text: "Subagent mentions Springer fiber.",
        })
        insertTextPart({
          sessionID: sChild.id,
          messageID: "msg_child_2",
          partID: "part_child_2",
          role: "user",
          text: "Subagent mentions Springer again.",
        })

        // Set explicit timestamps: sOld = 180d ago, sChild = 10d ago, sRecent = 1d ago (with ACP metadata).
        // Set time_created in a different order (sChild newest created, then sOld, then sRecent) to test sort="created".
        const acpMeta = JSON.stringify({ channel: { kind: "acp", advisor: "kiro", acpSessionID: "sess_test" } })
        Database.use((db) => {
          db.run(
            sql`UPDATE session SET time_updated = ${now - 180 * day}, time_created = ${now - 20 * day}, directory = '/tmp/proj-a' WHERE id = ${sOld.id}`,
          )
          db.run(
            sql`UPDATE session SET time_updated = ${now - 10 * day}, time_created = ${now - 5 * day}, directory = '/tmp/proj-b' WHERE id = ${sChild.id}`,
          )
          db.run(
            sql`UPDATE session SET time_updated = ${now - 1 * day}, time_created = ${now - 30 * day}, directory = '/tmp/proj-c', metadata = ${acpMeta} WHERE id = ${sRecent.id}`,
          )
        })

        Database.transaction((db) => SessionContentSearch.rebuild(db))
        yield* SessionContentSearch.backfill()

        // Relevance sort: recent top-level session beats 180-day-old session and child subagent session.
        const rel = SessionContentSearch.search({ query: "Springer", sort: "relevance", limit: 10 })
        expect(rel.total).toBe(3)
        expect(rel.results.map((r) => r.sessionID)).toEqual([sRecent.id, sOld.id, sChild.id])
        expect(rel.results[0]).toMatchObject({
          sessionID: sRecent.id,
          channelKind: "acp",
          channelAdvisor: "kiro",
          hits: 2,
        })
        expect(rel.results[0]?.matches).toHaveLength(2)
        expect(rel.results[1]?.channelAdvisor).toBeUndefined()

        // Recent sort: strictly ordered by time_updated DESC.
        const rec = SessionContentSearch.search({ query: "Springer", sort: "recent", limit: 10 })
        expect(rec.total).toBe(3)
        expect(rec.results.map((r) => r.sessionID)).toEqual([sRecent.id, sChild.id, sOld.id])

        // Created sort: strictly ordered by time_created DESC.
        const created = SessionContentSearch.search({ query: "Springer", sort: "created", limit: 10 })
        expect(created.total).toBe(3)
        expect(created.results.map((r) => r.sessionID)).toEqual([sChild.id, sOld.id, sRecent.id])

        // Multi-directory filter (opened projects scope).
        const multiDir = SessionContentSearch.search({
          query: "Springer",
          directories: ["/tmp/proj-a", "/tmp/proj-c"],
          sort: "recent",
          limit: 10,
        })
        expect(multiDir.total).toBe(2)
        expect(multiDir.results.map((r) => r.sessionID)).toEqual([sRecent.id, sOld.id])

        const emptyDirs = SessionContentSearch.search({ query: "Springer", directories: [], limit: 10 })
        expect(emptyDirs.total).toBe(0)
        expect(emptyDirs.results).toEqual([])

        // Offset pagination: page through all 3 results without drops or duplicates.
        const page1 = SessionContentSearch.search({ query: "Springer", sort: "relevance", limit: 2, offset: 0 })
        expect(page1.results.map((r) => r.sessionID)).toEqual([sRecent.id, sOld.id])
        expect(page1.total).toBe(3)
        expect(page1.nextOffset).toBe(2)

        const page2 = SessionContentSearch.search({
          query: "Springer",
          sort: "relevance",
          limit: 2,
          offset: page1.nextOffset,
        })
        expect(page2.results.map((r) => r.sessionID)).toEqual([sChild.id])
        expect(page2.total).toBe(3)
        expect(page2.nextOffset).toBeUndefined()

        yield* Session.use.remove(sChild.id)
        yield* Session.use.remove(sRecent.id)
        yield* Session.use.remove(sOld.id)
        Database.transaction((db) => SessionContentSearch.clear(db))
      }),
    { git: true },
  )

  it.instance(
    "ignores system-injected Quick Assistant and Quick Q&A context snapshots",
    () =>
      Effect.gen(function* () {
        yield* TestInstance
        Database.transaction((db) => SessionContentSearch.clear(db))

        const sQuick = yield* Session.use.create({ title: "Quick Assistant follow-up" })
        const injectedSnapshot =
          "<current-opencode-session>\ndirectory: /repo\nsession_id: ses_main\n<session-messages>\n<message>twisted affine Springer model</message>\n</session-messages>\n</current-opencode-session>\n\n"

        // Two follow-up questions that do NOT mention Springer themselves, only in the injected snapshot.
        insertTextPart({
          sessionID: sQuick.id,
          messageID: "msg_qa_1",
          partID: "part_qa_1",
          role: "user",
          text: `${injectedSnapshot}这里为什么满足正交关系？`,
        })
        insertTextPart({
          sessionID: sQuick.id,
          messageID: "msg_qa_2",
          partID: "part_qa_2",
          role: "user",
          text: `${injectedSnapshot}第二步的符号有没有笔误？`,
        })
        // One genuine assistant reply mentioning Springer.
        insertTextPart({
          sessionID: sQuick.id,
          messageID: "msg_qa_3",
          partID: "part_qa_3",
          role: "assistant",
          text: "这里用到的确实是 affine Springer fiber 的维数公式。",
        })

        // A Quick Q&A message where Springer only appears in <surrounding_message>, not in <user_question>.
        const sInline = yield* Session.use.create({ title: "Quick Q&A: 符号含义" })
        insertTextPart({
          sessionID: sInline.id,
          messageID: "msg_inline_1",
          partID: "part_inline_1",
          role: "user",
          text: [
            "You are answering a quick inline question about a selected excerpt from a conversation message. Be clear, direct, and concise.",
            "",
            "<selected_excerpt>",
            "这里的 $h^i$ 是什么？",
            "</selected_excerpt>",
            "",
            "<surrounding_message>",
            "这段话涉及 twisted affine Springer 模型。",
            "</surrounding_message>",
            "",
            "<user_question>",
            "这个上标代表对偶基吗？",
            "</user_question>",
          ].join("\n"),
        })

        Database.transaction((db) => SessionContentSearch.rebuild(db))
        yield* SessionContentSearch.backfill()

        const res = SessionContentSearch.search({ query: "Springer", limit: 10 })
        expect(res.results).toHaveLength(1)
        expect(res.results[0]).toMatchObject({
          sessionID: sQuick.id,
          partID: "part_qa_3",
          role: "assistant",
          hits: 1,
        })
        expect(res.results[0]?.matches).toBeUndefined()

        yield* Session.use.remove(sInline.id)
        yield* Session.use.remove(sQuick.id)
        Database.transaction((db) => SessionContentSearch.clear(db))
      }),
    { git: true },
  )
})
