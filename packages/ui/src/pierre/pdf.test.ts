import { expect, spyOn, test } from "bun:test"
import { loadPdfUrl, pdfBlob } from "./pdf"

test("large PDFs use a short object URL and preserve the exact byte range", async () => {
  const bytes = new Uint8Array(3 * 1024 * 1024 + 2).subarray(1, -1)
  bytes.set(new TextEncoder().encode("%PDF-1.7\n"))
  bytes[bytes.length - 1] = 255
  const blob = pdfBlob(bytes)
  expect(blob.type).toBe("application/pdf")
  expect(blob.size).toBe(bytes.length)
  const url = URL.createObjectURL(blob)
  try {
    expect(url.startsWith("blob:")).toBe(true)
    expect(url.length).toBeLessThan(128)
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(bytes)
  } finally {
    URL.revokeObjectURL(url)
  }
})

test("base64 attachments still produce a PDF blob", async () => {
  expect(await pdfBlob("data:application/pdf;base64,JVBERi0xLjc=").text()).toBe("%PDF-1.7")
  expect(await pdfBlob("data:application/pdf;name=doc.pdf;base64,JVBERi0xLjc=").text()).toBe("%PDF-1.7")
})

test("disposing an in-flight PDF aborts the read and ignores a late result", async () => {
  const pending = Promise.withResolvers<Uint8Array>()
  let signal: AbortSignal | undefined
  const results: unknown[] = []
  const dispose = loadPdfUrl(
    (value) => {
      signal = value
      return pending.promise
    },
    (url) => results.push(url),
    (error) => results.push(error),
  )
  dispose()
  expect(signal?.aborted).toBe(true)
  pending.resolve(new TextEncoder().encode("%PDF-1.7"))
  await pending.promise
  expect(results).toEqual([])
})

test("disposing a loaded PDF revokes its object URL", () => {
  using revoke = spyOn(URL, "revokeObjectURL")
  let result = ""
  const dispose = loadPdfUrl(
    "data:application/pdf;base64,JVBERi0xLjc=",
    (url) => {
      result = url
    },
    () => {},
  )
  expect(result.startsWith("blob:")).toBe(true)
  dispose()
  expect(revoke).toHaveBeenCalledWith(result)
})

test("empty, mislabeled and invalid sources cannot mount an empty viewer", () => {
  expect(() => pdfBlob(new Uint8Array())).toThrow()
  expect(() => pdfBlob(new TextEncoder().encode("not a PDF"))).toThrow()
  expect(() => pdfBlob("data:application/pdf;base64,")).toThrow()
  expect(() => pdfBlob("data:text/html;base64,JVBERi0xLjc=")).toThrow()
})
