import type { LocalProject } from "@/context/layout"

/** One server whose projects appear in the rail. */
export type RailServerGroup = {
  /** ServerConnection key, e.g. `sidecar` or `ssh:user@host` */
  key: string
  /** Project bucket in the server store, e.g. `local` or `ssh:user@host` */
  bucket: string
  label: string
  ssh: boolean
}

/**
 * Merge the live rail (active server) with the stored projects of every other
 * server, in a fixed group order so tiles never jump when the active server
 * changes. Tiles from inactive servers carry `railServer.active = false` and
 * are rendered as switch targets instead of sortable tiles.
 */
export function mergeRailProjects(input: {
  activeBucket: string
  groups: RailServerGroup[]
  live: LocalProject[]
  stored: (bucket: string) => Array<{ worktree: string; expanded: boolean }>
  cached: (bucket: string) => LocalProject[]
}): LocalProject[] {
  const active = input.groups.find((group) => group.bucket === input.activeBucket)
  // Unknown active server (plain http remote, extra agent): keep the old behaviour.
  if (!active) return input.live
  // Local-only setups stay untagged.
  const others = input.groups.some((group) => group !== active && input.stored(group.bucket).length > 0)
  if (!others && !active.ssh) return input.live
  return input.groups.flatMap((group) => {
    if (group.bucket === input.activeBucket) return input.live.map((project) => tag(project, group, true))
    const cached = new Map(input.cached(group.bucket).map((project) => [project.worktree, project]))
    return input
      .stored(group.bucket)
      .map((project) => tag({ ...cached.get(project.worktree), ...project }, group, false))
  })
}

function tag(project: LocalProject, group: RailServerGroup, active: boolean): LocalProject {
  return { ...project, railServer: { key: group.key, label: group.label, ssh: group.ssh, active } }
}

/** Unique id for drag-and-drop and keyed rendering; inactive servers may share paths. */
export function railProjectId(project: LocalProject) {
  const server = project.railServer
  return server && !server.active ? `${server.key}\n${project.worktree}` : project.worktree
}
