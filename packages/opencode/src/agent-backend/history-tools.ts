import { unsupported } from "./native-cuts"

// One tracker per native history. Results can arrive out of order within a batch.
export function historyTools() {
  const seen = new Set<string>()
  const pending = new Map<string, string>()
  return {
    call(id: unknown, name: unknown, input: unknown) {
      if (typeof id !== "string" || !id.trim() || seen.has(id) || typeof name !== "string" || !name.trim()) unsupported()
      if (!input || typeof input !== "object" || Array.isArray(input)) unsupported()
      seen.add(id)
      pending.set(id, name)
    },
    result(id: unknown, name?: unknown) {
      if (typeof id !== "string" || !pending.has(id) || (name !== undefined && pending.get(id) !== name)) unsupported()
      pending.delete(id)
    },
    get pending() {
      return pending.size > 0
    },
  }
}
