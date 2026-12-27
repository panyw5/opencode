import { Effect, Layer, Context, Schema, Stream, Scope } from "effect"
import { formatPatch, structuredPatch } from "diff"
import { Bus } from "@/bus"
import { BusEvent } from "@/bus/bus-event"
import { InstanceState } from "@/effect/instance-state"
import { FileWatcher } from "@/file/watcher"
import { Git } from "@/git"
import * as Log from "@opencode-ai/core/util/log"

const log = Log.create({ service: "vcs" })
const PATCH_CONTEXT_LINES = 2_147_483_647
const MAX_PATCH_BYTES = 10_000_000
const MAX_TOTAL_PATCH_BYTES = 10_000_000
export const MAX_RAW_DIFF_BYTES = MAX_TOTAL_PATCH_BYTES
type DiffOptions = {
  readonly context?: number
  readonly progress?: FileDiff[]
}

const emptyPatch = (file: string) => formatPatch(structuredPatch(file, file, "", "", "", "", { context: 0 }))

const nums = (list: Git.Stat[]) =>
  new Map(list.map((item) => [item.file, { additions: item.additions, deletions: item.deletions }] as const))

const merge = (...lists: Git.Item[][]) => {
  const out = new Map<string, Git.Item>()
  lists.flat().forEach((item) => {
    if (!out.has(item.file)) out.set(item.file, item)
  })
  return [...out.values()]
}

type BatchResult = {
  patches: Map<string, string>
  capped: boolean
  diffable?: ReadonlySet<string>
}

const emptyBatch = (): BatchResult => ({ patches: new Map<string, string>(), capped: false })

const parseQuotedPath = (value: string) => {
  let out = ""
  for (let idx = 1; idx < value.length; idx++) {
    const char = value[idx]
    if (char === '"') return { value: out, end: idx + 1 }
    if (char !== "\\") {
      out += char
      continue
    }

    const next = value[++idx]
    if (next === "t") out += "\t"
    else if (next === "n") out += "\n"
    else if (next === "r") out += "\r"
    else if (next === '"' || next === "\\") out += next
    else out += next ?? ""
  }
}

const parsePathToken = (value: string) => {
  if (!value.startsWith('"')) return value.split("\t")[0]
  return parseQuotedPath(value)?.value ?? value
}

const fileFromDiffPath = (value: string | undefined) => {
  if (!value || value === "/dev/null") return
  const file = parsePathToken(value)
  if (file.startsWith("a/") || file.startsWith("b/")) return file.slice(2)
  return file
}

const fileFromGitHeader = (header: string) => {
  if (header.startsWith('"')) {
    const first = parseQuotedPath(header)
    const second = first ? header.slice(first.end).trimStart() : undefined
    if (!second) return
    if (!second.startsWith('"')) return fileFromDiffPath(second)
    return fileFromDiffPath(parseQuotedPath(second)?.value)
  }

  const separator = header.indexOf(" b/")
  if (separator === -1) return
  return fileFromDiffPath(header.slice(separator + 1))
}

const fileFromPatchChunk = (chunk: string) => {
  const next = /^\+\+\+ (.+)$/m.exec(chunk)?.[1]
  const before = /^--- (.+)$/m.exec(chunk)?.[1]
  const file = fileFromDiffPath(next) ?? fileFromDiffPath(before)
  if (file) return file

  const header = /^diff --git (.+)$/m.exec(chunk)?.[1]
  return fileFromGitHeader(header ?? "")
}

const splitGitPatch = (patch: Git.Patch) => {
  const starts = [...patch.text.matchAll(/(?:^|\n)diff --git /g)].map((match) =>
    match[0].startsWith("\n") ? match.index + 1 : match.index,
  )
  const chunks = starts.map((start, index) => patch.text.slice(start, starts[index + 1] ?? patch.text.length))
  if (!patch.truncated) return chunks
  return chunks.slice(0, -1)
}

const batchPatches = Effect.fnUntraced(function* (
  git: Git.Interface,
  cwd: string,
  ref: string,
  list: Git.Item[],
  options?: DiffOptions & { readonly files?: readonly string[]; readonly diffable?: ReadonlySet<string> },
): Effect.fn.Return<BatchResult> {
  if (list.length === 0) return { patches: new Map<string, string>(), capped: false, diffable: options?.diffable }

  const result = yield* git.patchAll(cwd, ref, {
    context: options?.context ?? PATCH_CONTEXT_LINES,
    maxOutputBytes: MAX_TOTAL_PATCH_BYTES,
    files: options?.files,
  })
  if (result.truncated) log.warn("batched patch exceeded byte limit", { max: MAX_TOTAL_PATCH_BYTES })

  return {
    patches: splitGitPatch(result).reduce((acc, patch, index) => {
      const file = fileFromPatchChunk(patch) ?? list[index]?.file
      if (!file) return acc
      acc.set(file, (acc.get(file) ?? "") + patch)
      return acc
    }, new Map<string, string>()),
    capped: result.truncated || result.failed === true,
    diffable: options?.diffable,
  }
})

const nativePatch = Effect.fnUntraced(function* (
  git: Git.Interface,
  cwd: string,
  ref: string | undefined,
  item: Git.Item,
  options?: DiffOptions,
) {
  const result =
    item.code === "??" || !ref
      ? yield* git.patchUntracked(cwd, item.file, {
          context: options?.context ?? PATCH_CONTEXT_LINES,
          maxOutputBytes: MAX_PATCH_BYTES,
        })
      : yield* git.patch(cwd, ref, item.file, {
          context: options?.context ?? PATCH_CONTEXT_LINES,
          maxOutputBytes: MAX_PATCH_BYTES,
        })
  if (!result.truncated && result.text) return result.text

  if (result.truncated) log.warn("patch exceeded byte limit", { file: item.file, max: MAX_PATCH_BYTES })
  return emptyPatch(item.file)
})

const patchForItem = Effect.fnUntraced(function* (
  git: Git.Interface,
  cwd: string,
  ref: string | undefined,
  item: Git.Item,
  batch: BatchResult,
  capped: boolean,
  options?: DiffOptions,
) {
  if (capped) return

  const batched = batch.patches.get(item.file)
  if (batched !== undefined) return batched
  if (item.code !== "??" && batch.diffable && !batch.diffable.has(item.file)) return emptyPatch(item.file)
  if (item.code !== "??" && batch.capped) return emptyPatch(item.file)
  return yield* nativePatch(git, cwd, ref, item, options)
})

const files = Effect.fnUntraced(function* (
  git: Git.Interface,
  cwd: string,
  ref: string | undefined,
  list: Git.Item[],
  map: Map<string, { additions: number; deletions: number }>,
  batch: BatchResult,
  options?: DiffOptions,
) {
  const next = options?.progress ?? []
  const sorted = list.toSorted((a, b) => a.file.localeCompare(b.file))
  next.splice(
    0,
    next.length,
    ...sorted.map((item) => ({
      file: item.file,
      patch: emptyPatch(item.file),
      additions: 0,
      deletions: 0,
      status: item.status,
    })),
  )

  // Compute untracked file stats concurrently instead of sequentially.
  const untrackedItems = sorted.filter((item) => !map.has(item.file) && item.status === "added")
  const untrackedStats = new Map<string, { additions: number; deletions: number }>()
  if (untrackedItems.length > 0) {
    const resolved = yield* Effect.forEach(
      untrackedItems,
      (item) =>
        git.statUntracked(cwd, item.file).pipe(Effect.map((stat) => [item.file, stat] as const)),
      { concurrency: 8 },
    )
    for (const [file, stat] of resolved) {
      if (stat) untrackedStats.set(file, { additions: stat.additions, deletions: stat.deletions })
    }
  }

  let total = 0
  let capped = false

  for (const [index, item] of sorted.entries()) {
    const stat = map.get(item.file) ?? untrackedStats.get(item.file)
    let patch = yield* patchForItem(git, cwd, ref, item, batch, capped, options)
    if (patch !== undefined) {
      const bytes = Buffer.byteLength(patch)
      if (total + bytes > MAX_TOTAL_PATCH_BYTES) {
        log.warn("total patch budget exceeded", { max: MAX_TOTAL_PATCH_BYTES })
        const empty = emptyPatch(item.file)
        patch = total + Buffer.byteLength(empty) <= MAX_TOTAL_PATCH_BYTES ? empty : undefined
        capped = true
      }
      total += Buffer.byteLength(patch ?? "")
      capped ||= total >= MAX_TOTAL_PATCH_BYTES
    }
    next[index] = {
      file: item.file,
      patch,
      additions: stat?.additions ?? 0,
      deletions: stat?.deletions ?? 0,
      status: item.status,
    }
  }

  return next
})

const diffAgainstRef = Effect.fnUntraced(function* (
  git: Git.Interface,
  cwd: string,
  ref: string,
  options?: DiffOptions,
) {
  const startedAt = Date.now()
  const [list, extra] = yield* Effect.all([git.diff(cwd, ref), git.status(cwd)], { concurrency: 2 })
  const probed = yield* git.diffFiles(cwd, ref, list)
  const probedAt = Date.now()
  const [stats, batch] = yield* Effect.all(
    [
      git.stats(cwd, ref, { files: probed.files }),
      batchPatches(git, cwd, ref, list, { ...options, files: probed.files, diffable: probed.diffable }),
    ],
    { concurrency: 2 },
  )
  const untracked = extra.filter((item) => item.code === "??")
  log.info("diffAgainstRef prepared", {
    cwd,
    ref,
    tracked: list.length,
    diffable: probed.files.length,
    untracked: untracked.length,
    probeMs: probedAt - startedAt,
    batchMs: Date.now() - probedAt,
  })
  return yield* files(git, cwd, ref, merge(list, untracked), nums(stats), batch, options)
})

const track = Effect.fnUntraced(function* (
  git: Git.Interface,
  cwd: string,
  ref: string | undefined,
  options?: DiffOptions,
) {
  if (!ref) return yield* files(git, cwd, ref, yield* git.status(cwd), new Map(), emptyBatch(), options)
  return yield* diffAgainstRef(git, cwd, ref, options)
})

const rawDiff = Effect.fnUntraced(function* (git: Git.Interface, cwd: string) {
  const [hasHead, status] = yield* Effect.all([git.hasHead(cwd), git.status(cwd)], { concurrency: 2 })
  const parts: string[] = []
  let remaining = MAX_RAW_DIFF_BYTES

  const append = Effect.fnUntraced(function* (patch: Git.Patch) {
    const bytes = Buffer.byteLength(patch.text) + (parts.length && patch.text ? 1 : 0)
    if (patch.truncated || bytes > remaining) {
      log.warn("raw diff exceeded byte limit", { maxBytes: MAX_RAW_DIFF_BYTES })
      return yield* Effect.die(new Error(`Raw Git diff exceeds ${MAX_RAW_DIFF_BYTES} bytes`))
    }
    if (patch.failed) {
      log.warn("raw diff git command failed", { collectedBytes: MAX_RAW_DIFF_BYTES - remaining })
      return yield* Effect.die(new Error("Git could not generate a complete raw diff"))
    }
    if (patch.text) parts.push(patch.text)
    remaining -= bytes
  })

  if (hasHead) yield* append(yield* git.patchAll(cwd, "HEAD", { maxOutputBytes: remaining, onOutputLimit: "fail" }))
  for (const item of status) {
    if (item.code !== "??") continue
    yield* append(yield* git.patchUntracked(cwd, item.file, { maxOutputBytes: remaining, onOutputLimit: "fail" }))
  }
  return parts.join("\n")
})

export const Mode = Schema.Literals(["git", "branch"])
export type Mode = Schema.Schema.Type<typeof Mode>

export const Event = {
  BranchUpdated: BusEvent.define(
    "vcs.branch.updated",
    Schema.Struct({
      branch: Schema.optional(Schema.String),
    }),
  ),
}

export const WorktreeInfo = Schema.Struct({
  path: Schema.String,
  branch: Schema.optional(Schema.String),
  head: Schema.optional(Schema.String),
  bare: Schema.optional(Schema.Boolean),
  detached: Schema.optional(Schema.Boolean),
  locked: Schema.optional(Schema.String),
  prunable: Schema.optional(Schema.String),
}).annotate({ identifier: "VcsWorktreeInfo" })
export type WorktreeInfo = Schema.Schema.Type<typeof WorktreeInfo>

export const Info = Schema.Struct({
  branch: Schema.optional(Schema.String),
  default_branch: Schema.optional(Schema.String),
  branches: Schema.optional(Schema.Array(Schema.String)),
  worktrees: Schema.optional(Schema.Array(WorktreeInfo)),
}).annotate({ identifier: "VcsInfo" })
export type Info = Schema.Schema.Type<typeof Info>

export const FileDiff = Schema.Struct({
  file: Schema.String,
  // Mirrors Snapshot.FileDiff (see #26574). The current producer always
  // populates patch, but loosening matches the sibling schema so a
  // future code path that omits it can't crash /instance/vcs/diff.
  patch: Schema.optional(Schema.String),
  additions: Schema.Finite,
  deletions: Schema.Finite,
  status: Schema.optional(Schema.Literals(["added", "deleted", "modified"])),
}).annotate({ identifier: "VcsFileDiff" })
export type FileDiff = Schema.Schema.Type<typeof FileDiff>

export const FileStatus = Schema.Struct({
  file: Schema.String,
  additions: Schema.Finite,
  deletions: Schema.Finite,
  status: Schema.Literals(["added", "deleted", "modified"]),
}).annotate({ identifier: "VcsFileStatus" })
export type FileStatus = Schema.Schema.Type<typeof FileStatus>

export const ApplyInput = Schema.Struct({
  patch: Schema.String,
})
export type ApplyInput = Schema.Schema.Type<typeof ApplyInput>

export const ApplyResult = Schema.Struct({
  applied: Schema.Boolean,
})
export type ApplyResult = Schema.Schema.Type<typeof ApplyResult>

export class PatchApplyError extends Schema.TaggedErrorClass<PatchApplyError>()("VcsPatchApplyError", {
  message: Schema.String,
  reason: Schema.Literals(["non-git", "not-clean"]),
}) {}

export interface Interface {
  readonly init: () => Effect.Effect<void>
  readonly info: () => Effect.Effect<Info>
  readonly branch: () => Effect.Effect<string | undefined>
  readonly defaultBranch: () => Effect.Effect<string | undefined>
  readonly status: () => Effect.Effect<FileStatus[]>
  readonly diff: (mode: Mode, options?: DiffOptions) => Effect.Effect<FileDiff[]>
  readonly diffRaw: () => Effect.Effect<string>
  readonly apply: (input: ApplyInput) => Effect.Effect<ApplyResult, PatchApplyError>
}

interface State {
  current: string | undefined
  root: Git.Base | undefined
  diffs: Map<string, Effect.Effect<FileDiff[]>>
}

function parseWorktreeList(text: string) {
  type MutableWorktreeInfo = {
    path: string
    branch?: string
    head?: string
    bare?: boolean
    detached?: boolean
    locked?: string
    prunable?: string
  }
  const out: WorktreeInfo[] = []
  let item: MutableWorktreeInfo | undefined

  const push = () => {
    if (!item?.path) return
    out.push(item)
    item = undefined
  }

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) {
      push()
      continue
    }

    const [key, ...rest] = line.split(" ")
    const value = rest.join(" ").trim()

    if (key === "worktree") {
      push()
      item = { path: value }
      continue
    }

    if (!item) continue
    if (key === "branch") item.branch = value.replace(/^refs\/heads\//, "")
    else if (key === "HEAD") item.head = value
    else if (key === "bare") item.bare = true
    else if (key === "detached") item.detached = true
    else if (key === "locked") item.locked = value || "true"
    else if (key === "prunable") item.prunable = value || "true"
  }

  push()
  return out
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Vcs") {}

export const layer: Layer.Layer<Service, never, Git.Service | Bus.Service> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const git = yield* Git.Service
    const bus = yield* Bus.Service
    const scope = yield* Scope.Scope

    const branchList = Effect.fnUntraced(function* (cwd: string) {
      const result = yield* git.run(["branch", "--format=%(refname:short)"], { cwd })
      if (result.exitCode !== 0) return []
      return result
        .text()
        .split(/\r?\n/)
        .map((item) => item.trim())
        .filter(Boolean)
        .toSorted()
    })

    const worktreeList = Effect.fnUntraced(function* (cwd: string) {
      const result = yield* git.run(["worktree", "list", "--porcelain"], { cwd })
      if (result.exitCode !== 0) {
        log.warn("failed to list worktrees", { message: result.stderr.toString("utf8") || result.text() })
        return []
      }
      return parseWorktreeList(result.text())
    })

    const state = yield* InstanceState.make<State>(
      Effect.fn("Vcs.state")(function* (ctx) {
        if (ctx.project.vcs !== "git") {
          return { current: undefined, root: undefined, diffs: new Map() }
        }

        const get = Effect.fnUntraced(function* () {
          return yield* git.branch(ctx.directory)
        })
        const [current, root] = yield* Effect.all([git.branch(ctx.directory), git.defaultBranch(ctx.directory)], {
          concurrency: 2,
        })
        const value: State = { current, root, diffs: new Map() }
        log.info("initialized", { branch: value.current, default_branch: value.root?.name })

        yield* (yield* bus.subscribe(FileWatcher.Event.Updated)).pipe(
          Stream.filter((evt) => evt.properties.file.endsWith("HEAD")),
          Stream.runForEach((_evt) =>
            Effect.gen(function* () {
              const next = yield* get()
              if (next !== value.current) {
                log.info("branch changed", { from: value.current, to: next })
                value.current = next
                yield* bus.publish(Event.BranchUpdated, { branch: next })
              }
            }),
          ),
          Effect.forkScoped,
        )

        return value
      }),
    )

    const service: Interface = Service.of({
      init: Effect.fn("Vcs.init")(function* () {
        yield* InstanceState.get(state).pipe(Effect.forkIn(scope))
      }),
      info: Effect.fn("Vcs.info")(function* () {
        const value = yield* InstanceState.get(state)
        const ctx = yield* InstanceState.context
        if (ctx.project.vcs !== "git") {
          return {
            branch: undefined,
            default_branch: undefined,
            branches: [],
            worktrees: [],
          }
        }

        const [branches, worktrees] = yield* Effect.all([branchList(ctx.worktree), worktreeList(ctx.worktree)], {
          concurrency: 2,
        })

        return {
          branch: value.current,
          default_branch: value.root?.name,
          branches,
          worktrees,
        }
      }),
      branch: Effect.fn("Vcs.branch")(function* () {
        return yield* InstanceState.use(state, (x) => x.current)
      }),
      defaultBranch: Effect.fn("Vcs.defaultBranch")(function* () {
        return yield* InstanceState.use(state, (x) => x.root?.name)
      }),
      status: Effect.fn("Vcs.status")(function* () {
        const ctx = yield* InstanceState.context
        if (ctx.project.vcs !== "git") return []
        const ref = (yield* git.hasHead(ctx.directory)) ? "HEAD" : undefined
        const [list, stats] = yield* Effect.all(
          [git.status(ctx.directory), ref ? git.stats(ctx.directory, ref) : Effect.succeed([])],
          { concurrency: 2 },
        )
        const map = nums(stats)
        return yield* Effect.forEach(
          list.toSorted((a, b) => a.file.localeCompare(b.file)),
          (item) =>
            Effect.gen(function* () {
              const stat =
                map.get(item.file) ??
                (item.status === "added" ? yield* git.statUntracked(ctx.worktree, item.file) : undefined)
              return {
                file: item.file,
                additions: stat?.additions ?? 0,
                deletions: stat?.deletions ?? 0,
                status: item.status,
              } satisfies FileStatus
            }),
          { concurrency: 8 },
        )
      }),
      diff: Effect.fn("Vcs.diff")(function* (mode: Mode, options?: DiffOptions) {
        const value = yield* InstanceState.get(state)
        const ctx = yield* InstanceState.context
        if (ctx.project.vcs !== "git") return []
        const key = `${mode}:${options?.context ?? PATCH_CONTEXT_LINES}`
        const existing = value.diffs.get(key)
        if (existing) {
          log.info("diff joined", { directory: ctx.directory, key })
          return yield* existing
        }
        const progress: FileDiff[] = []
        const startedAt = Date.now()
        const compute = Effect.gen(function* () {
          log.info("diff start", { directory: ctx.directory, key })
          const opts = { ...options, progress }
          if (mode === "git")
            return yield* track(git, ctx.directory, (yield* git.hasHead(ctx.directory)) ? "HEAD" : undefined, opts)
          if (!value.root || (value.current && value.current === value.root.name)) return []
          const ref = yield* git.mergeBase(ctx.directory, value.root.ref)
          return ref ? yield* diffAgainstRef(git, ctx.directory, ref, opts) : []
        }).pipe(
          Effect.timeoutOrElse({
            duration: "20 seconds",
            orElse: () => {
              log.warn("diff timed out; returning partial result", {
                directory: ctx.directory,
                key,
                files: progress.length,
              })
              return Effect.succeed(progress)
            },
          }),
          Effect.ensuring(
            Effect.sync(() => {
              value.diffs.delete(key)
              log.info("diff settled", { directory: ctx.directory, key, durationMs: Date.now() - startedAt })
            }),
          ),
        )
        const cached = yield* Effect.cached(compute)
        value.diffs.set(key, cached)
        return yield* cached
      }),
      diffRaw: Effect.fn("Vcs.diffRaw")(function* () {
        const ctx = yield* InstanceState.context
        if (ctx.project.vcs !== "git") return ""
        return yield* Effect.timeoutOrElse(rawDiff(git, ctx.directory), {
          duration: "45 seconds",
          orElse: () =>
            Effect.suspend(() => {
              log.warn("raw diff timed out")
              return Effect.die(new Error("Raw Git diff timed out"))
            }),
        })
      }),
      apply: Effect.fn("Vcs.apply")(function* (input: ApplyInput) {
        const ctx = yield* InstanceState.context
        if (ctx.project.vcs !== "git") {
          return yield* new PatchApplyError({
            message: "Patch can't be applied because the project is not git-based",
            reason: "non-git",
          })
        }
        const applied = yield* git.applyPatch(ctx.directory, input.patch)
        if (applied.exitCode !== 0) {
          return yield* new PatchApplyError({
            message: "Patch can't be applied",
            reason: "not-clean",
          })
        }
        return { applied: true }
      }),
    })
    return service
  }),
)

export const defaultLayer = layer.pipe(Layer.provide(Git.defaultLayer), Layer.provide(Bus.layer))

export * as Vcs from "./vcs"
