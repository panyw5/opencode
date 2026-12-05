export function createSessionCacheProtection(keyFor: (directory: string) => string) {
  const directories = new Map<string, Map<string, number>>()

  return {
    retain(directory: string, sessionID: string) {
      const key = keyFor(directory)
      const sessions = directories.get(key) ?? new Map<string, number>()
      directories.set(key, sessions)
      sessions.set(sessionID, (sessions.get(sessionID) ?? 0) + 1)
      let released = false
      return () => {
        if (released) return
        released = true
        const count = sessions.get(sessionID)!
        if (count > 1) sessions.set(sessionID, count - 1)
        else sessions.delete(sessionID)
        if (sessions.size === 0) directories.delete(key)
      }
    },
    sessions(directory: string) {
      return directories.get(keyFor(directory))?.keys()
    },
  }
}
