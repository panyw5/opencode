import { usePrompt } from "./prompt"
import type { LineComment } from "./comment-session"

export { createCommentSessionForTest, type LineComment } from "./comment-session"

// Synchronous UI adapter. Background operations use the bound session directly.
export function useComments() {
  const prompt = usePrompt()
  const comments = () => prompt.session().comments
  return {
    ready: () => comments().ready(),
    list: (file: string) => comments().list(file),
    all: () => comments().all(),
    add: (input: Omit<LineComment, "id" | "time">) => comments().add(input),
    remove: (file: string, id: string) => comments().remove(file, id),
    update: (file: string, id: string, comment: string) => comments().update(file, id, comment),
    replace: (items: LineComment[]) => comments().replace(items),
    clear: () => comments().clear(),
    focus: () => comments().focus(),
    setFocus: (value: { file: string; id: string } | null) => comments().setFocus(value),
    clearFocus: () => comments().clearFocus(),
    active: () => comments().active(),
    setActive: (value: { file: string; id: string } | null) => comments().setActive(value),
    clearActive: () => comments().clearActive(),
  }
}
