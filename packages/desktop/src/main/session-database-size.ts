import { stat } from "node:fs/promises"
import { isAbsolute, join } from "node:path"

export async function sessionDatabaseSize(dataHome: string, override?: string): Promise<number | null> {
  if (override === ":memory:") return 0
  // The desktop sidecar disables channel-specific databases.
  const path = override && isAbsolute(override) ? override : join(dataHome, "opencode", override || "opencode.db")
  try {
    const sizes = await Promise.all(
      [path, `${path}-wal`, `${path}-shm`].map(async (file) => {
        const info = await stat(file).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error
        })
        return info && info.isFile() ? info.size : 0
      }),
    )
    return sizes.reduce((sum, size) => sum + size, 0)
  } catch {
    return null
  }
}
