import type { usePrompt } from "@/context/prompt"
import type { AttachmentSnapshot, AttachmentScope, ConsumePhase, SendRoute } from "./composer-attachments"
import { createComposerAttachments } from "./composer-attachments"

// A send owns a snapshot, never the next contents of the editor. A draft may
// become a session before the request fails, even in a background workspace.
export function submissionComposer(
  source: ReturnType<ReturnType<typeof usePrompt>["capture"]>,
  scope: AttachmentScope,
  captured: AttachmentSnapshot,
) {
  const attachments = createComposerAttachments(source.composer)
  const revision = source.composer.revision()
  let cleared: number | undefined
  const comments = source.comments.all().filter((item) => captured.context.some((chip) =>
    chip.type === "file" && chip.path === item.file && chip.commentID === item.id,
  )).map((item) => ({ ...item }))
  let consumed = false
  return {
    consume(route: SendRoute, phase: ConsumePhase) {
      if (consumed || !source.connected() || source.composer.revision() !== revision) return
      consumed = true
      attachments.consume(captured, route, scope, phase)
      cleared = source.composer.revision()
      if (route !== "prompt") return
      for (const item of comments) {
        const current = source.comments.list(item.file).find((value) => value.id === item.id)
        if (current?.comment === item.comment) source.comments.remove(item.file, item.id)
      }
    },
    async recover(target: AttachmentScope, id: string) {
      const lease = source.destination(target)
      try {
        const { composer, queue } = lease.value
        await composer.ready.promise
        const item = { id, parts: captured.prompt, items: captured.context, comments }
        if (!source.connected() || !queue.empty() || (composer === source.composer && cleared !== composer.revision())) {
          await queue.save(item)
          return
        }
        composer.restoreQueued(item)
        await composer.ready.checkpoint()
      } finally {
        lease.release()
      }
    },
  }
}
