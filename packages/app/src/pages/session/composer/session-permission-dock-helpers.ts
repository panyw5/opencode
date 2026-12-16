import type { PermissionRequest } from "@opencode-ai/sdk/v2"

export function consultPermissionNotice(request: PermissionRequest) {
  if (request.permission === "external_consult_operation") return "session.permission.consult.operation"
  const mode = request.metadata?.permission_mode
  if (request.metadata?.enforcement !== "prompt" || typeof mode !== "string" || !mode.trim()) return undefined
  return mode === "read-only" ? "session.permission.consult.promptReadOnly" : "session.permission.consult.promptScope"
}

export function consultWriteOnceOnly(request: PermissionRequest) {
  return (
    (request.permission === "external_consult_write" || request.permission === "external_consult_operation") &&
    request.always.length === 0
  )
}

export type ExternalPermissionView = {
  backend: "acp" | "cli"
  advisor?: string
  kind?: string
  description?: string
  command?: string
  locations: string[]
  rawInput?: string
  collapseInput: boolean
  content?: unknown[]
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

function commandFromValue(value: unknown): string | undefined {
  const str = text(value)
  if (str) return str
  if (Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string")) {
    const joined = value.join(" ").trim()
    return joined || undefined
  }
  return undefined
}

function firstField(
  input: Record<string, unknown>,
  keys: readonly string[],
  extract: (value: unknown) => string | undefined = text,
): { key: string; value: string } | undefined {
  for (const key of keys) {
    const value = extract(Reflect.get(input, key))
    if (value) return { key, value }
  }
  return undefined
}

const COMMAND_KEYS = ["command", "cmd"] as const
const DESCRIPTION_KEYS = ["description", "reason", "summary"] as const
const TARGET_KEYS = ["file_path", "filePath", "path", "url", "pattern", "query"] as const

export function parseExternalPermission(request: PermissionRequest): ExternalPermissionView | undefined {
  const metadata = request.metadata
  if (!metadata) return undefined
  const backend = metadata.backend
  if (backend !== "acp" && backend !== "cli") return undefined
  if (
    request.permission !== "external_agent_tool" &&
    !(request.permission === "external_consult_operation" && backend === "acp")
  )
    return undefined

  const tool = record(metadata.toolCall)
  const field = (key: string): unknown => (tool ? Reflect.get(tool, key) : undefined)

  const advisor = text(metadata.advisor)
  const kind = text(field("kind"))
  const toolCallId = field("toolCallId")
  const rawTitle = text(field("title"))
  const title = rawTitle && rawTitle !== toolCallId ? rawTitle : undefined

  const rawLocations = field("locations")
  const locationPaths = new Set<string>()
  const locations = Array.isArray(rawLocations)
    ? rawLocations.flatMap((item: unknown) => {
        const location = record(item)
        if (!location) return []
        const path = text(Reflect.get(location, "path"))
        if (!path) return []
        locationPaths.add(path)
        const line = Reflect.get(location, "line")
        return [typeof line === "number" ? `${path}:${line}` : path]
      })
    : []

  const rawContent = field("content")
  const content = Array.isArray(rawContent) && rawContent.length ? rawContent : undefined

  const rawInputValue = field("rawInput")
  if (backend === "cli") {
    return {
      backend,
      advisor,
      kind,
      description: title,
      locations,
      rawInput:
        rawInputValue == null
          ? undefined
          : typeof rawInputValue === "string"
            ? rawInputValue
            : JSON.stringify(rawInputValue, null, 2),
      collapseInput: false,
      content,
    }
  }

  const inputRecord = record(rawInputValue)
  const consumedKeys = new Set<string>()
  let consumedPrimitiveInput = false

  let command: string | undefined
  let inputDescription: string | undefined

  if (inputRecord) {
    const cmdField = firstField(inputRecord, COMMAND_KEYS, commandFromValue)
    if (cmdField) {
      command = cmdField.value
      consumedKeys.add(cmdField.key)
    }

    const descField = firstField(inputRecord, DESCRIPTION_KEYS)
    if (descField) {
      inputDescription = descField.value
      consumedKeys.add(descField.key)
    }

    if (locations.length > 0) {
      for (const key of ["file_path", "filePath", "path"] as const) {
        const val = text(Reflect.get(inputRecord, key))
        if (val && locationPaths.has(val)) consumedKeys.add(key)
      }
    } else if (!command) {
      const targetField = firstField(inputRecord, TARGET_KEYS)
      if (targetField) {
        locations.push(targetField.value)
        consumedKeys.add(targetField.key)
      }
    }
  } else if (kind === "execute") {
    const str = text(rawInputValue)
    if (str) {
      command = str
      consumedPrimitiveInput = true
    }
  }

  let description: string | undefined
  if (!command && kind === "execute" && title) {
    command = title
    description = inputDescription
  } else {
    const titleMatchesCommand = title !== undefined && command !== undefined && title === command
    description = inputDescription ?? (titleMatchesCommand ? undefined : title)
  }

  const hasPrimary = command !== undefined || locations.length > 0
  let rawInput: string | undefined
  let collapseInput = false

  if (rawInputValue != null && !consumedPrimitiveInput) {
    if (inputRecord) {
      const remainingKeys = Object.keys(inputRecord).filter((key) => !consumedKeys.has(key))
      if (remainingKeys.length > 0) {
        rawInput = JSON.stringify(inputRecord, null, 2)
        collapseInput = hasPrimary
      } else if (!hasPrimary && !description) {
        rawInput = JSON.stringify(inputRecord, null, 2)
      }
    } else {
      rawInput = typeof rawInputValue === "string" ? rawInputValue : JSON.stringify(rawInputValue, null, 2)
      collapseInput = hasPrimary
    }
  }

  return {
    backend,
    advisor,
    kind,
    description,
    command,
    locations,
    rawInput,
    collapseInput,
    content,
  }
}

export function formatExternalPermissionHint(agent: ExternalPermissionView): string {
  const detail = agent.backend === "acp" ? (agent.description ?? agent.kind) : agent.kind
  return [agent.advisor, agent.backend.toUpperCase(), detail].filter(Boolean).join(" · ")
}
