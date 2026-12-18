import type { Part } from "@opencode-ai/sdk/v2/client"

// Feed the same draft extractor as legacy messages, without executing content.
export function v2ForkParts(message: {
  id: string
  text: string
  files?: { uri: string; mime: string; name?: string; source?: { text: string; start: number; end: number } }[]
  agents?: { name: string; source?: { text: string; start: number; end: number } }[]
}): Part[] {
  const base = { sessionID: "", messageID: message.id }
  return [
    { ...base, id: `${message.id}:text`, type: "text", text: message.text },
    ...(message.files ?? []).map(
      (file, index): Part => ({
        ...base,
        id: `${message.id}:file:${index}`,
        type: "file",
        mime: file.mime,
        url: file.uri,
        filename: file.name,
        source: file.source
          ? {
              type: "file",
              path: file.uri,
              text: { value: file.source.text, start: file.source.start, end: file.source.end },
            }
          : undefined,
      }),
    ),
    ...(message.agents ?? []).map(
      (agent, index): Part => ({
        ...base,
        id: `${message.id}:agent:${index}`,
        type: "agent",
        name: agent.name,
        source: agent.source
          ? { value: agent.source.text, start: agent.source.start, end: agent.source.end }
          : undefined,
      }),
    ),
  ]
}
