import { workspaceKey } from "@/pages/layout/helpers"

/**
 * Which server connection owns a session tab.
 *
 * Tabs from every server share one tab bar. A tab created on a server records
 * that server's connection key (`sidecar`, `ssh:user@host`, ...). Tabs persisted
 * before this field existed are attributed by project bucket: a directory that
 * only an SSH server's project list contains belongs to that server; one in the
 * local list belongs to the local sidecar. Undefined means unknown.
 */
export function sessionTabServer(
  tab: { directory: string; server?: string },
  buckets: Record<string, ReadonlyArray<{ worktree: string }>>,
): string | undefined {
  if (tab.server) return tab.server
  const contains = (items: ReadonlyArray<{ worktree: string }> | undefined) => {
    const dir = workspaceKey(tab.directory)
    return (items ?? []).some((item) => {
      const root = workspaceKey(item.worktree)
      return dir === root || dir.startsWith(root.endsWith("/") ? root : `${root}/`)
    })
  }
  const ssh = Object.keys(buckets).filter((key) => key.startsWith("ssh:") && contains(buckets[key]))
  const local = contains(buckets.local)
  if (ssh.length === 1 && !local) return ssh[0]
  if (local && ssh.length === 0) return "sidecar"
  return undefined
}

/**
 * Whether the active main server can answer for this tab. Tabs owned by another
 * server must not be probed (a 404 there means "not on this server", not
 * "deleted") and must switch servers before they open.
 */
export function sessionTabOnServer(owner: string | undefined, active: string | undefined) {
  return owner === undefined || owner === active
}
