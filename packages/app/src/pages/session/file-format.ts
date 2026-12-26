import { getFilename } from "@opencode-ai/core/util/path"

type Plugin = NonNullable<import("prettier").Options["plugins"]>[number]
type Language = { parser: string; plugins: () => Promise<Plugin[]> }

const estree = () => import("prettier/plugins/estree").then((mod) => mod.default ?? mod)
const babel = async () => [await import("prettier/plugins/babel").then((mod) => mod.default ?? mod), await estree()]
const typescript = async () => [
  await import("prettier/plugins/typescript").then((mod) => mod.default ?? mod),
  await estree(),
]
const markdown = async () => [await import("prettier/plugins/markdown").then((mod) => mod.default ?? mod)]
const postcss = async () => [await import("prettier/plugins/postcss").then((mod) => mod.default ?? mod)]
const html = async () => [await import("prettier/plugins/html").then((mod) => mod.default ?? mod)]
const yaml = async () => [await import("prettier/plugins/yaml").then((mod) => mod.default ?? mod)]
const graphql = async () => [await import("prettier/plugins/graphql").then((mod) => mod.default ?? mod)]

const LANGUAGES: Record<string, Language> = {
  md: { parser: "markdown", plugins: markdown },
  markdown: { parser: "markdown", plugins: markdown },
  mdx: { parser: "mdx", plugins: markdown },
  js: { parser: "babel", plugins: babel },
  jsx: { parser: "babel", plugins: babel },
  mjs: { parser: "babel", plugins: babel },
  cjs: { parser: "babel", plugins: babel },
  ts: { parser: "typescript", plugins: typescript },
  tsx: { parser: "typescript", plugins: typescript },
  mts: { parser: "typescript", plugins: typescript },
  cts: { parser: "typescript", plugins: typescript },
  json: { parser: "json", plugins: babel },
  jsonc: { parser: "jsonc", plugins: babel },
  json5: { parser: "json5", plugins: babel },
  css: { parser: "css", plugins: postcss },
  scss: { parser: "scss", plugins: postcss },
  less: { parser: "less", plugins: postcss },
  html: { parser: "html", plugins: html },
  htm: { parser: "html", plugins: html },
  vue: { parser: "vue", plugins: html },
  yaml: { parser: "yaml", plugins: yaml },
  yml: { parser: "yaml", plugins: yaml },
  graphql: { parser: "graphql", plugins: graphql },
  gql: { parser: "graphql", plugins: graphql },
}

function languageOf(path: string) {
  const name = getFilename(path).toLowerCase()
  const dot = name.lastIndexOf(".")
  return dot < 0 ? undefined : LANGUAGES[name.slice(dot + 1)]
}

/** Whether "format document" knows the file type. */
export function fileFormatSupported(path: string) {
  return languageOf(path) !== undefined
}

/**
 * Formats `text` with Prettier's browser build. The parser and its plugins load on first use, so
 * the editor bundle does not carry them. Line endings follow the input (CRLF stays CRLF).
 */
export async function formatFileText(path: string, text: string) {
  const language = languageOf(path)
  if (!language) throw new Error(`No formatter for ${getFilename(path)}`)
  const started = performance.now()
  const [{ format }, plugins] = await Promise.all([import("prettier/standalone"), language.plugins()])
  const result = await format(text, {
    parser: language.parser,
    plugins,
    endOfLine: text.includes("\r\n") ? "crlf" : "lf",
  })
  console.debug(
    `[file-format] path=${path} parser=${language.parser} chars=${text.length}->${result.length} ms=${(performance.now() - started).toFixed(1)}`,
  )
  return result
}
