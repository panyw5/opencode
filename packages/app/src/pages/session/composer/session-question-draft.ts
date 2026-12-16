import type { QuestionAnswer, QuestionRequest } from "@opencode-ai/sdk/v2"
import { createQuestionSubmissionGuard, type QuestionImage } from "./session-question-dock-helpers"

export function questionKey(backend: string, directory: string, request: Pick<QuestionRequest, "id" | "sessionID">) {
  return JSON.stringify([backend, directory, request.sessionID, request.id])
}

export type QuestionDraft = {
  tab: number
  answers: QuestionAnswer[]
  custom: string[]
  customOn: boolean[]
  images: QuestionImage[][]
  editing: boolean
}

function copyDraft(draft: QuestionDraft): QuestionDraft {
  return {
    tab: draft.tab,
    answers: draft.answers.map((parts) => parts?.map((part) => (typeof part === "string" ? part : { ...part })) ?? []),
    custom: [...draft.custom],
    customOn: [...draft.customOn],
    images: draft.images.map((images) => images?.map((image) => ({ ...image })) ?? []),
    editing: draft.editing,
  }
}

export function createQuestionDraftCache() {
  const entries = new Map<
    string,
    { draft?: QuestionDraft; submission: ReturnType<typeof createQuestionSubmissionGuard> }
  >()

  return {
    open(key: string) {
      const entry = entries.get(key) ?? { draft: undefined, submission: createQuestionSubmissionGuard() }
      entries.set(key, entry)
      return {
        draft: entry.draft && copyDraft(entry.draft),
        submission: entry.submission,
        save(draft: QuestionDraft) {
          // A dock may be disposed after another view has settled its request.
          if (entries.get(key) !== entry) return
          entry.draft = copyDraft(draft)
        },
      }
    },
    finish(key: string) {
      entries.delete(key)
    },
  }
}

export const questionDrafts = createQuestionDraftCache()
