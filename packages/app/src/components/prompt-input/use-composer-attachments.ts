import { usePrompt } from "@/context/prompt"
import { createComposerAttachments } from "./composer-attachments"

/** Must be called during component or hook setup, inside `PromptProvider`. */
export const useComposerAttachments = () => createComposerAttachments(usePrompt())
