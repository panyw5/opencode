// Navigating an iframe directly to a large data URL can produce about:blank#blocked.
export function pdfBlob(source: Uint8Array | string) {
  const bytes = typeof source === "string" ? decodePdf(source) : source
  if (!new TextDecoder().decode(bytes.subarray(0, 1024)).includes("%PDF-")) {
    throw new Error("Missing PDF header")
  }
  const part =
    bytes.buffer instanceof ArrayBuffer
      ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      : bytes.slice()
  return new Blob([part], { type: "application/pdf" })
}

function decodePdf(url: string) {
  const prefix = /^data:application\/pdf(?:;[^,]*)?;base64,/i.exec(url)
  if (!prefix) throw new Error("Invalid PDF data URL")
  return Uint8Array.from(atob(url.slice(prefix[0].length)), (char) => char.charCodeAt(0))
}

export function loadPdfUrl(
  source: string | ((signal: AbortSignal) => Promise<Uint8Array>),
  ready: (url: string, size: number) => void,
  failed: (error: unknown) => void,
) {
  const controller = new AbortController()
  let url: string | undefined
  const load = async () => {
    const data = typeof source === "string" ? source : await source(controller.signal)
    if (controller.signal.aborted) return
    const blob = pdfBlob(data)
    url = URL.createObjectURL(blob)
    ready(url, blob.size)
  }
  void load().catch((error) => {
    if (!controller.signal.aborted) failed(error)
  })
  return () => {
    controller.abort()
    if (url) URL.revokeObjectURL(url)
  }
}
