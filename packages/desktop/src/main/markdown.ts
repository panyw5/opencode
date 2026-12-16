import { marked } from "marked"

const renderer = new marked.Renderer()

renderer.link = function (token) {
  return marked.Renderer.prototype.link.call(this, token).replace(
    /^(<a [^>]*?)>/,
    '$1 class="external-link" target="_blank" rel="noopener noreferrer">',
  )
}

export function parseMarkdown(input: string) {
  return marked(input, {
    renderer,
    breaks: false,
    gfm: true,
  })
}
