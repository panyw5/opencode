import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import type { Info } from "./shell"
import type { SessionID } from "@/session/schema"

// A shell can outlive its originating session run. Only its PTY owner executes requests.
export const ShellTable = sqliteTable(
  "background_shell",
  {
    id: text().primaryKey(),
    location: text().notNull(),
    session_id: text().$type<SessionID>().notNull(),
    owner_id: text().notNull(),
    pid: integer().notNull(),
    info: text({ mode: "json" }).$type<Info>(),
    request: text({ enum: ["stop", "background"] }),
    deadline: integer(),
  },
  (table) => [
    index("background_shell_location").on(table.location, table.session_id),
    index("background_shell_owner").on(table.owner_id, table.location, table.request),
  ],
)
