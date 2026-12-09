export function createDirectoryGuard<Child>(input: {
  rev: (directoryKey: string) => number
  lookup: (directoryKey: string) => Child | undefined
}) {
  return function guard(
    directoryKey: string,
    child: Child,
    labelOrOpts?: string | { label?: string; lookup?: (directoryKey: string) => Child | undefined },
  ) {
    const label = typeof labelOrOpts === "string" ? labelOrOpts : (labelOrOpts?.label ?? "write")
    const lookup = typeof labelOrOpts === "object" && labelOrOpts?.lookup ? labelOrOpts.lookup : input.lookup
    const mark = input.rev(directoryKey)
    return () => {
      const ok = input.rev(directoryKey) === mark && lookup(directoryKey) === child
      if (!ok) console.debug(`[global-sync] guard drop stale ${label} directory=${directoryKey}`)
      return ok
    }
  }
}

/** Delete `key` only if it still maps to `value`. Returns whether it deleted. */
export function deleteIfCurrent<K, V>(map: Map<K, V>, key: K, value: V, label = "booting") {
  if (map.get(key) !== value) {
    console.debug(`[global-sync] ${label} skip stale cleanup key=${String(key)}`)
    return false
  }
  map.delete(key)
  return true
}
