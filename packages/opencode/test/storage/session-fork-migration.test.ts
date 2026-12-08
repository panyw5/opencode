import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { drizzle } from "drizzle-orm/bun-sqlite"
import { migrate } from "drizzle-orm/bun-sqlite/migrator"
import { readFileSync, readdirSync } from "node:fs"
import path from "node:path"

const folder = path.join(import.meta.dir, "../../migration")
const entries = readdirSync(folder, { withFileTypes: true })
  .filter((x) => x.isDirectory())
  .map((x) => ({
    name: x.name,
    timestamp: Number(x.name.split("_")[0]),
    sql: readFileSync(path.join(folder, x.name, "migration.sql"), "utf8"),
  }))
  .sort((a, b) => a.timestamp - b.timestamp)
const current = entries.filter((x) => x.name.includes("_session_fork"))

for (const old of [false, true])
  test(`session fork migration preserves ${old ? "legacy sessions" : "empty database"} without title inference`, () => {
    const sqlite = new Database(":memory:")
    try {
      const db = drizzle({ client: sqlite })
      migrate(
        db,
        entries.filter((x) => !x.name.includes("_session_fork")),
      )
      if (old) {
        sqlite.run(
          "INSERT INTO project (id,worktree,time_created,time_updated,sandboxes) VALUES ('p','/tmp/p',1,1,'[]')",
        )
        sqlite.run(
          "INSERT INTO session (id,project_id,slug,directory,title,version,time_created,time_updated) VALUES ('s','p','s','/tmp/p','Old (fork #1)','test',1,1)",
        )
      }
      migrate(db, current)
      expect(sqlite.query("SELECT * FROM session_fork").all()).toHaveLength(0)
      expect(sqlite.query("PRAGMA foreign_key_list(session_fork)").all()).toHaveLength(0)
      expect(sqlite.query("PRAGMA index_list(session_fork)").all()).toHaveLength(8)
      if (old) expect(sqlite.query("SELECT title FROM session WHERE id='s'").get()).toEqual({ title: "Old (fork #1)" })
      const insert = sqlite.query(
        "INSERT INTO session_fork (id,source_session_id,target_session_id,request_scope,request_id,status,revision,time_created,data) VALUES (?,?,?,?,?,'preparing',0,1,'{}')",
      )
      insert.run("f1", "absent-source", "new-target", "scope", "key")
      expect(() => insert.run("f2", "s", "new-target", "scope", "key2")).toThrow()
      expect(() => insert.run("f3", "s", "other-target", "scope", "key")).toThrow()
    } finally {
      sqlite.close()
    }
  })
