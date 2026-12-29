import { defineWebExtension } from "@opencode-ai/extension-kit/web"
import { matchLatex } from "./provider"

export default defineWebExtension({
  id: "panyw5.latex-completion",
  apiVersion: 1,
  activate(context) {
    context.log.info("activating LaTeX completion")
    context.completions.register({
      id: "latex",
      match: (query) => matchLatex(query),
    })
  },
})
