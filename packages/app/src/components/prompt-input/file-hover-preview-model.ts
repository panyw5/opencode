import type { FileContent } from "@opencode-ai/sdk/v2"
import { dataUrlFromMediaValue } from "@opencode-ai/ui/pierre/media"

export type HoverPreviewKind = "image" | "svg" | "text" | "none"

export type HoverPreviewData =
  | {
      kind: "image"
      src: string
      mimeType?: string
    }
  | {
      kind: "text"
      lines: string[]
      totalLines: number
      truncated: boolean
      empty: boolean
    }

const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "ico", "apng"])

const NON_PREVIEWABLE_EXTENSIONS = new Set([
  // Documents & office
  "pdf",
  "doc",
  "docx",
  "ppt",
  "pptx",
  "xls",
  "xlsx",
  "odt",
  "ods",
  "odp",
  "epub",
  // Audio
  "mp3",
  "wav",
  "ogg",
  "oga",
  "ogv",
  "ogx",
  "flac",
  "aac",
  "wma",
  "m4a",
  "weba",
  "opus",
  // Video
  "mp4",
  "avi",
  "mov",
  "wmv",
  "flv",
  "webm",
  "mkv",
  "m4v",
  // Non-web image / raw formats
  "tif",
  "tiff",
  "heic",
  "heif",
  "jxl",
  "svgz",
  "raw",
  "cr2",
  "nef",
  "arw",
  "dng",
  "orf",
  "raf",
  "pef",
  "x3f",
  // Archives
  "zip",
  "tar",
  "gz",
  "gzip",
  "bz",
  "bz2",
  "bzip",
  "bzip2",
  "7z",
  "rar",
  "xz",
  "lz",
  "z",
  "zst",
  // Binaries, executables, libraries, packages
  "exe",
  "dll",
  "pdb",
  "bin",
  "so",
  "dylib",
  "o",
  "a",
  "lib",
  "dmg",
  "iso",
  "img",
  "vmdk",
  "apk",
  "ipa",
  "aab",
  "xapk",
  "app",
  "pkg",
  "deb",
  "rpm",
  "snap",
  "flatpak",
  "appimage",
  "msi",
  "msp",
  "jar",
  "war",
  "ear",
  "class",
  "kotlin_module",
  "dex",
  "vdex",
  "odex",
  "oat",
  "art",
  "wasm",
  "bc",
  "ko",
  "sys",
  "drv",
  "efi",
  "rom",
  "com",
  "pyc",
  "pyo",
  "node",
  // Fonts
  "ttf",
  "otf",
  "woff",
  "woff2",
  "eot",
  // Databases & binary data
  "sqlite",
  "sqlite3",
  "db",
  "mdb",
  "parquet",
  "arrow",
  "feather",
  "npy",
  "npz",
  "pkl",
  "pickle",
  "h5",
  "hdf5",
  "pt",
  "pth",
  "onnx",
  "safetensors",
  "ckpt",
  "gguf",
  // Design binaries
  "psd",
  "ai",
  "sketch",
  "fig",
  "xd",
  "blend",
  "fbx",
  "glb",
])

export const MAX_PREVIEW_LINES = 16
export const MAX_PREVIEW_LINE_CHARS = 160
export const MAX_PREVIEW_TOTAL_CHARS = 1800

function basenameExtension(path: string): string {
  const base = path.split(/[\\/]/).pop() ?? ""
  const dot = base.lastIndexOf(".")
  if (dot <= 0 || dot === base.length - 1) return ""
  return base.slice(dot + 1).toLowerCase()
}

export function classifyHoverPreviewKind(path: string | undefined): HoverPreviewKind {
  if (!path || !path.trim()) return "none"
  if (path.endsWith("/") || path.endsWith("\\")) return "none"
  const ext = basenameExtension(path)
  if (ext === "svg") return "svg"
  if (IMAGE_EXTENSIONS.has(ext)) return "image"
  if (NON_PREVIEWABLE_EXTENSIONS.has(ext)) return "none"
  return "text"
}

export function buildHoverPreviewData(
  kind: Exclude<HoverPreviewKind, "none">,
  content: FileContent | undefined,
): HoverPreviewData | undefined {
  if (!content || content.type === "binary") return undefined

  if (kind === "image" || kind === "svg") {
    if (!content.content) return undefined
    const src = dataUrlFromMediaValue(content, kind)
    if (!src) return undefined
    return {
      kind: "image",
      src,
      mimeType: content.mimeType,
    }
  }

  if (content.encoding === "base64") return undefined
  if (typeof content.content !== "string") return undefined
  if (content.content.includes("\u0000")) return undefined

  const normalized = content.content.replace(/\r\n?/g, "\n")
  if (normalized.length === 0) {
    return {
      kind: "text",
      lines: [],
      totalLines: 0,
      truncated: false,
      empty: true,
    }
  }

  const rawLines = normalized.endsWith("\n") ? normalized.slice(0, -1).split("\n") : normalized.split("\n")
  const totalLines = rawLines.length
  const lines: string[] = []
  let truncated = totalLines > MAX_PREVIEW_LINES
  let totalChars = 0

  for (let i = 0; i < Math.min(rawLines.length, MAX_PREVIEW_LINES); i++) {
    let line = rawLines[i] ?? ""
    if (line.length > MAX_PREVIEW_LINE_CHARS) {
      line = `${line.slice(0, MAX_PREVIEW_LINE_CHARS)}…`
      truncated = true
    }
    if (totalChars + line.length > MAX_PREVIEW_TOTAL_CHARS && lines.length > 0) {
      truncated = true
      break
    }
    lines.push(line)
    totalChars += line.length
  }

  return {
    kind: "text",
    lines,
    totalLines,
    truncated,
    empty: false,
  }
}
