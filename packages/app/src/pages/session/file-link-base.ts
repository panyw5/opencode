/**
 * Resolve a Markdown file link against the file that contains it.
 *
 * `base` is the workspace-relative path of the previewed source file (the
 * `data-file-link-base` attribute of the file preview). Relative links follow
 * Markdown semantics and resolve against the source file's directory. Links
 * without a base (chat messages) and absolute links keep their original value.
 * Returns undefined when the link climbs above the workspace root.
 */
export function resolveFileLinkPath(raw: string, base: string | undefined, windows: boolean) {
  if (!base || !raw) return raw
  if (/^(?:[\\/]|~|[A-Za-z]:[\\/])/.test(raw) || (windows && raw.startsWith("\\\\"))) return raw
  const split = (value: string) => (windows ? value.split(/[\\/]/) : value.split("/"))
  const absolute = base.startsWith("/")
  const out = split(base).slice(0, -1).filter((part) => part && part !== ".")
  for (const part of split(raw)) {
    if (!part || part === ".") continue
    if (part !== "..") {
      out.push(part)
      continue
    }
    if (out.length === 0) return
    out.pop()
  }
  if (out.length === 0) return
  return `${absolute ? "/" : ""}${out.join("/")}`
}
