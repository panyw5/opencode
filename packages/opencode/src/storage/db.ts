import { type SQLiteBunDatabase } from "drizzle-orm/bun-sqlite"
import { migrate } from "drizzle-orm/bun-sqlite/migrator"
import { type SQLiteTransaction } from "drizzle-orm/sqlite-core"
export * from "drizzle-orm"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { LocalContext } from "@/util/local-context"
import { Global } from "@opencode-ai/core/global"
import * as Log from "@opencode-ai/core/util/log"
import { NamedError } from "@opencode-ai/core/util/error"
import path from "path"
import { readFileSync, readdirSync, existsSync } from "fs"
import { Flag } from "@opencode-ai/core/flag/flag"
import { InstallationChannel } from "@opencode-ai/core/installation/version"
import { EffectBridge } from "@/effect/bridge"
import { init } from "#db"
import { Effect, Schema } from "effect"
import * as UpstreamMigration from "./upstream-migration"
import { withSQLiteLockRetry } from "./sqlite-lock"

declare const OPENCODE_MIGRATIONS: { sql: string; timestamp: number; name: string }[] | undefined

export const NotFoundError = NamedError.create("NotFoundError", {
  message: Schema.String,
})

const log = Log.create({ service: "db" })

type DatabaseFlags = Pick<RuntimeFlags.Info, "disableChannelDb" | "skipMigrations">

const readRuntimeFlags = () =>
  Effect.runSync(RuntimeFlags.Service.useSync((flags) => flags).pipe(Effect.provide(RuntimeFlags.defaultLayer)))

export function getChannelPath(flags: Pick<DatabaseFlags, "disableChannelDb"> = readRuntimeFlags()) {
  if (["latest", "beta", "prod"].includes(InstallationChannel) || flags.disableChannelDb)
    return path.join(Global.Path.data, "opencode.db")
  const safe = InstallationChannel.replace(/[^a-zA-Z0-9._-]/g, "-")
  return path.join(Global.Path.data, `opencode-${safe}.db`)
}

export const getPath = (flags?: Pick<DatabaseFlags, "disableChannelDb">) => {
  if (Flag.OPENCODE_DB) {
    if (Flag.OPENCODE_DB === ":memory:" || path.isAbsolute(Flag.OPENCODE_DB)) return Flag.OPENCODE_DB
    return path.join(Global.Path.data, Flag.OPENCODE_DB)
  }
  const result = getChannelPath(flags)
  log.info(
    `database path resolved path=${result} dataPath=${Global.Path.data} xdgDataHome=${process.env.XDG_DATA_HOME} home=${require("os").homedir()}`,
  )
  return result
}

export type Transaction = SQLiteTransaction<"sync", void>

type Client = ReturnType<typeof init>

type Journal = { sql: string; timestamp: number; name: string }[]

type RawSQLiteStatement = {
  all: (...params: unknown[]) => unknown[]
}

type RawSQLiteClient = {
  query?: (sql: string) => RawSQLiteStatement
  prepare?: (sql: string) => RawSQLiteStatement
}

// Drizzle's migrate overloads trigger expensive variance checks here; narrow to the journal overload we actually use.
const migrateFromJournal = migrate as unknown as (db: SQLiteBunDatabase, entries: Journal) => void

function applyMigrations(db: SQLiteBunDatabase, entries: Journal) {
  migrateFromJournal(db, entries)
}

function rawAll(db: Client, sql: string, ...params: unknown[]) {
  const client = db.$client as unknown as RawSQLiteClient
  if (client.query) return client.query(sql).all(...params) as Record<string, unknown>[]
  if (client.prepare) return client.prepare(sql).all(...params) as Record<string, unknown>[]
  throw new Error("SQLite client does not support raw all queries")
}

function hasTable(db: Client, table: string) {
  return rawAll(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1", table).length > 0
}

function sqlString(value: string) {
  return `'${value.replaceAll("'", "''")}'`
}

function seedDrizzleJournal(db: Client) {
  if (!hasTable(db, "project")) return

  db.run(`
    CREATE TABLE IF NOT EXISTS __drizzle_migrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      hash text NOT NULL,
      created_at numeric,
      name text,
      applied_at TEXT
    )
  `)

  const columns = new Set(rawAll(db, "PRAGMA table_info(__drizzle_migrations)").map((column) => String(column.name)))
  if (!columns.has("name")) db.run("ALTER TABLE __drizzle_migrations ADD COLUMN name text")
  if (!columns.has("applied_at")) db.run("ALTER TABLE __drizzle_migrations ADD COLUMN applied_at TEXT")

  const existingNames = new Set(
    rawAll(db, "SELECT name FROM __drizzle_migrations WHERE name IS NOT NULL").map((row) => String(row.name)),
  )

  // Prefer names already recorded by the upstream migration tracker.
  if (hasTable(db, "migration")) {
    const rows = rawAll(db, "SELECT id FROM migration")
    let inserted = 0
    for (const row of rows) {
      const name = String(row.id)
      if (existingNames.has(name)) continue
      db.run(`
        INSERT OR IGNORE INTO __drizzle_migrations (hash, created_at, name, applied_at)
        VALUES (${sqlString(name)}, ${Date.now()}, ${sqlString(name)}, ${sqlString(new Date().toISOString())})
      `)
      inserted++
    }
    if (inserted > 0) {
      log.info("seeded drizzle journal from migration table", { count: inserted })
      return
    }
  }

  // Fallback: mark the baseline migration so CREATE TABLE does not re-run.
  if (existingNames.has("20260127222353_familiar_lady_ursula")) return
  db.run(`
    INSERT OR IGNORE INTO __drizzle_migrations (hash, created_at, name, applied_at)
    VALUES (
      '20260127222353_familiar_lady_ursula',
      ${Date.now()},
      '20260127222353_familiar_lady_ursula',
      ${sqlString(new Date().toISOString())}
    )
  `)
  log.info("seeded drizzle journal with baseline migration")
}

function reconcileSessionFavoriteMigration(db: Client, entries: Journal, dbPath: string) {
  const entry = entries.find((entry) => entry.name === "20260907144648_session_favorite")
  if (!entry || !hasTable(db, "session") || !hasTable(db, "__drizzle_migrations")) return

  const recorded = () =>
    rawAll(db, "SELECT name FROM __drizzle_migrations WHERE name = ? LIMIT 1", entry.name).length > 0
  const column = () => rawAll(db, "PRAGMA table_info(session)").find((column) => column.name === "time_favorited")
  if (recorded() || !column()) return

  // An earlier build recorded 20260907191858_session_favorite, sometimes without
  // its index. Verify both schema changes before recording the canonical name.
  log.warn("reconciling existing session favorite migration", {
    path: dbPath,
    migration: entry.name,
    recorded: rawAll(db, "SELECT name FROM __drizzle_migrations WHERE name LIKE '%_session_favorite'").map(
      (row) => row.name,
    ),
  })
  withSQLiteLockRetry(
    () =>
      db.transaction(
        () => {
          // Recheck after acquiring the write lock in case another sidecar repaired it.
          if (recorded()) return
          const field = column()
          if (
            !field ||
            String(field.type).toUpperCase() !== "INTEGER" ||
            field.notnull !== 0 ||
            field.dflt_value !== null ||
            field.pk !== 0
          ) {
            throw new Error("Cannot reconcile session favorite migration: incompatible session.time_favorited column")
          }
          log.info("session favorite migration column verified", { migration: entry.name })

          const index = "session_time_favorited_idx"
          db.run(`CREATE INDEX IF NOT EXISTS ${index} ON session (time_favorited)`)
          const definition = rawAll(db, "PRAGMA index_list(session)").find((row) => row.name === index)
          const columns = rawAll(db, `PRAGMA index_info(${index})`)
          if (
            !definition ||
            definition.unique !== 0 ||
            definition.partial !== 0 ||
            columns.length !== 1 ||
            columns[0].name !== "time_favorited"
          ) {
            throw new Error(`Cannot reconcile session favorite migration: incompatible ${index} index`)
          }
          log.info("session favorite migration index verified", { migration: entry.name, index })

          db.run(`
            INSERT INTO __drizzle_migrations (hash, created_at, name, applied_at)
            VALUES ('', ${entry.timestamp}, ${sqlString(entry.name)}, ${sqlString(new Date().toISOString())})
          `)
          log.info("session favorite migration journal recorded", { migration: entry.name })
        },
        { behavior: "immediate" },
      ),
    { operation: "reconcile session favorite migration", databasePath: dbPath },
  )
  log.info("session favorite migration reconciled", { path: dbPath, migration: entry.name })
}

function createSessionMessageSeqIndexes(db: Client) {
  db.run("DROP INDEX IF EXISTS session_message_session_idx")
  db.run("DROP INDEX IF EXISTS session_message_session_type_idx")
  db.run("DROP INDEX IF EXISTS session_message_session_seq_idx")
  db.run("DROP INDEX IF EXISTS session_message_session_type_time_created_id_idx")
  db.run("CREATE UNIQUE INDEX session_message_session_seq_idx ON session_message (session_id, seq)")
  db.run("CREATE INDEX IF NOT EXISTS session_message_session_type_seq_idx ON session_message (session_id, type, seq)")
  db.run(
    "CREATE INDEX IF NOT EXISTS session_message_session_time_created_id_idx ON session_message (session_id, time_created, id)",
  )
  db.run("CREATE INDEX IF NOT EXISTS session_message_time_created_idx ON session_message (time_created)")
}

function repairSessionMessageSchema(db: Client) {
  const columns = rawAll(db, "PRAGMA table_info(session_message)")
  if (columns.length === 0) return
  const names = new Set(columns.map((column) => column.name))
  if (names.has("seq")) {
    createSessionMessageSeqIndexes(db)
    return
  }

  log.warn("repairing stale session_message schema", { missing: "seq" })
  db.run("PRAGMA foreign_keys = OFF")
  try {
    db.run("BEGIN TRANSACTION")
    db.run("DROP INDEX IF EXISTS session_message_session_seq_idx")
    db.run("DROP INDEX IF EXISTS session_message_session_type_seq_idx")
    db.run("DROP INDEX IF EXISTS session_message_session_time_created_id_idx")
    db.run("DROP INDEX IF EXISTS session_message_session_idx")
    db.run("DROP INDEX IF EXISTS session_message_session_type_idx")
    db.run("DROP INDEX IF EXISTS session_message_time_created_idx")
    db.run(`
      CREATE TABLE session_message_next (
        id text PRIMARY KEY,
        session_id text NOT NULL,
        type text NOT NULL,
        seq integer NOT NULL,
        time_created integer NOT NULL,
        time_updated integer NOT NULL,
        data text NOT NULL,
        CONSTRAINT fk_session_message_session_id_session_id_fk
          FOREIGN KEY (session_id) REFERENCES session(id) ON DELETE CASCADE
      )
    `)
    db.run(`
      INSERT INTO session_message_next (id, session_id, type, seq, time_created, time_updated, data)
      SELECT
        id,
        session_id,
        type,
        row_number() OVER (PARTITION BY session_id ORDER BY time_created, id) - 1,
        time_created,
        time_updated,
        data
      FROM session_message
    `)
    db.run("DROP TABLE session_message")
    db.run("ALTER TABLE session_message_next RENAME TO session_message")
    createSessionMessageSeqIndexes(db)
    db.run("COMMIT")
    log.info("repaired stale session_message schema")
  } catch (err) {
    try {
      db.run("ROLLBACK")
    } catch {
      // Ignore rollback failures so the original schema repair error is preserved.
    }
    throw err
  } finally {
    db.run("PRAGMA foreign_keys = ON")
  }
}

function ensureSessionGraphStorageTriggers(db: Client) {
  if (!hasTable(db, "session_graph_clock") || !hasTable(db, "session_message")) return
  // The compatibility repair above may rebuild session_message and drop its
  // triggers after the SQL journal has run. Reassert only these derived clocks.
  db.run(`CREATE TRIGGER IF NOT EXISTS session_graph_v2_first AFTER INSERT ON session_message
    WHEN NOT EXISTS (SELECT 1 FROM message WHERE session_id=NEW.session_id)
      AND NOT EXISTS (SELECT 1 FROM session_message WHERE session_id=NEW.session_id AND id<>NEW.id)
    BEGIN UPDATE session_graph_clock SET revision=revision+1 WHERE id=1; END`)
  db.run(`CREATE TRIGGER IF NOT EXISTS session_graph_v2_last AFTER DELETE ON session_message
    WHEN NOT EXISTS (SELECT 1 FROM message WHERE session_id=OLD.session_id)
      AND NOT EXISTS (SELECT 1 FROM session_message WHERE session_id=OLD.session_id)
    BEGIN UPDATE session_graph_clock SET revision=revision+1 WHERE id=1; END`)
}

/**
 * Convert accidental upstream row-level permission (action/resource) back to
 * the fork JSON-blob model (project_id + data). Ledger ids amazing_prowler /
 * lowly_union_jack complete without changing structure on purpose.
 */
function repairPermissionSchema(db: Client) {
  const columns = rawAll(db, "PRAGMA table_info(permission)")
  if (columns.length === 0) return
  const names = new Set(columns.map((column) => column.name))
  if (names.has("data")) return
  if (!names.has("action") || !names.has("resource")) return

  log.warn("repairing stale permission schema", { columns: "action,resource" })
  db.run("PRAGMA foreign_keys = OFF")
  try {
    db.run("BEGIN TRANSACTION")
    db.run("DROP INDEX IF EXISTS permission_project_action_resource_idx")
    db.run(`
      CREATE TABLE permission_next (
        project_id text PRIMARY KEY,
        time_created integer NOT NULL,
        time_updated integer NOT NULL,
        data text NOT NULL,
        CONSTRAINT fk_permission_project_id_project_id_fk
          FOREIGN KEY (project_id) REFERENCES project(id) ON DELETE CASCADE
      )
    `)
    db.run(`
      INSERT INTO permission_next (project_id, time_created, time_updated, data)
      SELECT
        project_id,
        min(time_created),
        max(time_updated),
        json_group_array(json_object('permission', action, 'pattern', resource, 'action', 'allow'))
      FROM permission
      GROUP BY project_id
    `)
    db.run("DROP TABLE permission")
    db.run("ALTER TABLE permission_next RENAME TO permission")
    db.run("COMMIT")
    log.info("repaired stale permission schema")
  } catch (err) {
    try {
      db.run("ROLLBACK")
    } catch {
      // Ignore rollback failures so the original schema repair error is preserved.
    }
    throw err
  } finally {
    db.run("PRAGMA foreign_keys = ON")
  }
}

function time(tag: string) {
  const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(tag)
  if (!match) return 0
  return Date.UTC(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6]),
  )
}

function migrations(dir: string): Journal {
  const dirs = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)

  const sql = dirs
    .map((name) => {
      const file = path.join(dir, name, "migration.sql")
      if (!existsSync(file)) return
      return {
        sql: readFileSync(file, "utf-8"),
        timestamp: time(name),
        name,
      }
    })
    .filter(Boolean) as Journal

  return sql.sort((a, b) => a.timestamp - b.timestamp)
}

let client: Client | undefined
let loaded = false

export const Client = Object.assign(
  (flags: DatabaseFlags = readRuntimeFlags()): Client => {
    if (loaded) return client as Client

    const dbPath = getPath(flags)
    log.info("opening database", { path: dbPath })

    const db = init(dbPath)

    try {
      // Seed drizzle journal when empty/missing but schema already exists (CLI DBs often track
      // applied migrations only in the `migration` table, leaving __drizzle_migrations empty).
      seedDrizzleJournal(db)

      db.run("PRAGMA journal_mode = WAL")
      db.run("PRAGMA synchronous = NORMAL")
      db.run("PRAGMA busy_timeout = 5000")
      db.run("PRAGMA cache_size = -64000")
      db.run("PRAGMA foreign_keys = ON")
      db.run("PRAGMA wal_checkpoint(PASSIVE)")

      // Apply schema migrations
      const entries =
        typeof OPENCODE_MIGRATIONS !== "undefined"
          ? OPENCODE_MIGRATIONS
          : migrations(path.join(import.meta.dirname, "../../migration"))
      if (entries.length > 0) {
        log.info("applying migrations", {
          count: entries.length,
          mode: typeof OPENCODE_MIGRATIONS !== "undefined" ? "bundled" : "dev",
        })
        if (flags.skipMigrations) {
          for (const item of entries) {
            item.sql = "select 1;"
          }
        } else {
          reconcileSessionFavoriteMigration(db, entries, dbPath)
        }
        applyMigrations(db, entries)
        log.info("schema migrations applied", { path: dbPath, count: entries.length })
      }
      UpstreamMigration.apply(db, dbPath, { pathContext: UpstreamMigration.localPathContext(process.platform) })
      repairSessionMessageSchema(db)
      ensureSessionGraphStorageTriggers(db)
      repairPermissionSchema(db)
    } catch (error) {
      log.error("database initialization failed", {
        path: dbPath,
        error: String(error),
        cause: error instanceof Error ? String(error.cause ?? "") : undefined,
      })
      db.$client.close()
      throw error
    }

    client = db
    loaded = true
    return db
  },
  {
    reset: () => {
      loaded = false
      client = undefined
    },
    loaded: () => loaded,
  },
)

export function close() {
  if (!Client.loaded()) return
  Client().$client.close()
  Client.reset()
}

export type TxOrDb = Transaction | Client

const ctx = LocalContext.create<{
  tx: TxOrDb
  effects: (() => void | Promise<void>)[]
  inTx?: boolean
}>("database")

export function use<T>(callback: (trx: TxOrDb) => T): T {
  try {
    return callback(ctx.use().tx)
  } catch (err) {
    if (err instanceof LocalContext.NotFound) {
      const effects: (() => void | Promise<void>)[] = []
      const result = ctx.provide({ effects, tx: Client(), inTx: false }, () => callback(Client()))
      for (const effect of effects) effect()
      return result
    }
    throw err
  }
}

export function effect(fn: () => any | Promise<any>) {
  const bound = EffectBridge.bind(fn)
  try {
    ctx.use().effects.push(bound)
  } catch {
    bound()
  }
}

/**
 * Run `callback` inside a SAVEPOINT scoped to the ambient transaction. A
 * failure rolls back only the savepoint's writes without aborting the outer
 * transaction — used by SyncEvent batching to keep per-event failure
 * isolation inside a single immediate transaction.
 */
export function savepoint<T>(callback: (tx: TxOrDb) => T): T {
  const current = ctx.use()
  if (!current.inTx) {
    throw new Error("Database.savepoint must be called inside a transaction")
  }
  let result!: T
  const pending = current.effects.length
  try {
    ;(current.tx as Transaction).transaction((nested) => {
      result = ctx.provide({ tx: nested, effects: current.effects, inTx: true }, () => callback(nested))
    })
  } catch (error) {
    current.effects.length = pending
    throw error
  }
  return result
}

type NotPromise<T> = T extends Promise<any> ? never : T

export function transaction<T>(
  callback: (tx: TxOrDb) => NotPromise<T>,
  options?: {
    behavior?: "deferred" | "immediate" | "exclusive"
    operation?: string
  },
): NotPromise<T> {
  try {
    return callback(ctx.use().tx)
  } catch (err) {
    if (err instanceof LocalContext.NotFound) {
      const execute = () => {
        const effects: (() => void | Promise<void>)[] = []
        const txCallback = EffectBridge.bind((tx: TxOrDb) =>
          ctx.provide({ tx, effects, inTx: true }, () => callback(tx)),
        )
        return {
          result: Client().transaction(txCallback, { behavior: options?.behavior }),
          effects,
        }
      }
      const outcome =
        options?.behavior === "immediate"
          ? withSQLiteLockRetry(execute, {
              operation: options.operation ?? "database transaction",
              databasePath: getPath(),
            })
          : execute()
      for (const effect of outcome.effects) effect()
      return outcome.result as NotPromise<T>
    }
    throw err
  }
}

export * as Database from "./db"
