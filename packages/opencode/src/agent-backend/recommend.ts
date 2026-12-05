import { acpCommands } from "@opencode-ai/util/acp-command"
import * as Log from "@opencode-ai/core/util/log"
import { AcpAgentClient } from "./acp-client"
import type { AcpConfig } from "./schema"

const log = Log.create({ service: "agent-backend.recommend" })

type Capabilities = { list: boolean; load: boolean }

async function probe(advisor: string, command: AcpConfig["command"], signal: AbortSignal): Promise<Capabilities> {
  const client = new AcpAgentClient({
    config: {
      type: "acp",
      command,
      ...(advisor === "droid"
        ? { env: { DROID_DISABLE_AUTO_UPDATE: "true", FACTORY_DROID_AUTO_UPDATE_ENABLED: "false" } }
        : {}),
    },
    cwd: "/",
    onEvent: () => {},
    requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
  })
  try {
    await client.start(signal, { initializeOnly: true })
    return { list: client.canListSessions, load: Boolean(client.capabilities?.loadSession) }
  } finally {
    await client.stop()
  }
}

export async function recommendAcpCommand(advisor: string, signal: AbortSignal, handshake = probe) {
  let best: ({ command: string[] } & Capabilities) | undefined
  for (const candidate of acpCommands(advisor)) {
    signal.throwIfAborted()
    const command: AcpConfig["command"] = [...candidate]
    try {
      const capabilities = await handshake(advisor, command, AbortSignal.any([signal, AbortSignal.timeout(5000)]))
      log.info(
        `candidate advisor=${advisor} command=${command.join(" ")} list=${capabilities.list} load=${capabilities.load}`,
      )
      if (capabilities.list && capabilities.load) return { command, ...capabilities }
      if (!best || (!best.load && capabilities.load)) best = { command, ...capabilities }
    } catch (error) {
      signal.throwIfAborted()
      log.info(`candidate unavailable advisor=${advisor} command=${command.join(" ")}`, { error })
    }
  }
  return best ?? { list: false, load: false }
}
