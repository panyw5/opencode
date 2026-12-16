import type { QuestionRequest } from "@opencode-ai/sdk/v2"
import { useGlobalSDK } from "@/context/global-sdk"
import { useGlobalSync } from "@/context/global-sync-context"
import { ServerConnection, useServer } from "@/context/server"
import { domainFromDirectory } from "@/pages/layout/extra-agents"
import { finishQuestionResponse } from "./session-question-dock-helpers"
import { questionDrafts, questionKey } from "./session-question-draft"

export function useQuestionResponse() {
  const server = useServer()
  const sync = useGlobalSync()
  const sdk = useGlobalSDK()
  const backend = (directory: string) => {
    const domain = domainFromDirectory(directory)
    const connection = server.currentFor(domain)
    return JSON.stringify([domain, connection && ServerConnection.key(connection), connection?.http.url])
  }

  return {
    backend,
    capture(directory: string, request: Pick<QuestionRequest, "id" | "sessionID">) {
      const domain = domainFromDirectory(directory)
      const connection = server.currentFor(domain)
      const runtime = connection && sdk.forDomain(domain)
      const origin = backend(directory)
      const { id, sessionID } = request
      const key = questionKey(origin, directory, request)
      const current = () =>
        !!runtime &&
        runtime.url === connection?.http.url &&
        backend(directory) === origin &&
        sdk.forDomain(domain).version === runtime.version
      return {
        key,
        current,
        finish(missing = false) {
          finishQuestionResponse({
            directory,
            sessionID,
            id,
            current,
            missing,
            discard: () => questionDrafts.finish(key),
            interactions: sync.interactions,
          })
        },
      }
    },
  }
}
