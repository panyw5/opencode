import { cmd } from "./cmd"

export const AgentToolsBridgeCommand = cmd({
  command: "agent-tools-bridge",
  describe: false,
  async handler() {
    const { serveToolBridge } = await import("../../agent-backend/tool-bridge")
    await serveToolBridge()
  },
})
