import { describe, expect, test } from "bun:test"
import {
  createPermissionReconciler,
  PermissionAutoRetryError,
  PermissionReconcilerDisposedError,
  PermissionReplyTimeoutError,
} from "./permission-reconciler"

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function deferred() {
  let resolve!: () => void
  let reject!: (error: unknown) => void
  const promise = new Promise<void>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function setup(options: { timeoutMs?: number; resolvedTtlMs?: number } = {}) {
  const counter = { changed: 0 }
  const reconciler = createPermissionReconciler({ changed: () => counter.changed++, ...options })
  return { reconciler, counter }
}

describe("permission reconciler", () => {
  test("unknown key is manual", () => {
    const { reconciler } = setup()
    expect(reconciler.state("dir:req1")).toBe("manual")
  })

  test("automatic reply is auto-pending in flight, then resolved", async () => {
    const { reconciler, counter } = setup()
    const gate = deferred()
    const result = reconciler.respond("k", true, () => gate.promise)
    expect(reconciler.state("k")).toBe("auto-pending")
    gate.resolve()
    await result
    expect(reconciler.state("k")).toBe("resolved")
    expect(counter.changed).toBe(2)
    reconciler.dispose()
  })

  test("manual reply is responding in flight", async () => {
    const { reconciler } = setup()
    const gate = deferred()
    const result = reconciler.respond("k", false, () => gate.promise)
    expect(reconciler.state("k")).toBe("responding")
    gate.resolve()
    await result
    expect(reconciler.state("k")).toBe("resolved")
    reconciler.dispose()
  })

  test("concurrent replies share one promise and one send", async () => {
    const { reconciler } = setup()
    const gate = deferred()
    const calls = { count: 0 }
    const send = () => {
      calls.count++
      return gate.promise
    }
    const first = reconciler.respond("k", true, send)
    const second = reconciler.respond("k", false, send)
    const third = reconciler.respond("k", true, send)
    expect(second).toBe(first)
    expect(third).toBe(first)
    gate.resolve()
    await Promise.all([first, second, third])
    expect(calls.count).toBe(1)
    reconciler.dispose()
  })

  test("concurrent callers all see the same rejection", async () => {
    const { reconciler } = setup()
    const gate = deferred()
    const first = reconciler.respond("k", false, () => gate.promise)
    const second = reconciler.respond("k", false, () => Promise.resolve())
    gate.reject(new Error("boom"))
    await expect(first).rejects.toThrow("boom")
    await expect(second).rejects.toThrow("boom")
    reconciler.dispose()
  })

  test("resolved key deduplicates later replies without sending", async () => {
    const { reconciler } = setup()
    await reconciler.respond("k", false, () => Promise.resolve())
    const calls = { count: 0 }
    await reconciler.respond("k", true, async () => {
      calls.count++
    })
    await reconciler.respond("k", false, async () => {
      calls.count++
    })
    expect(calls.count).toBe(0)
    reconciler.dispose()
  })

  test("resolved state expires after TTL and returns to manual", async () => {
    const { reconciler, counter } = setup({ resolvedTtlMs: 20 })
    await reconciler.respond("k", false, () => Promise.resolve())
    expect(reconciler.state("k")).toBe("resolved")
    const before = counter.changed
    await wait(40)
    expect(reconciler.state("k")).toBe("manual")
    expect(counter.changed).toBe(before + 1)
    reconciler.dispose()
  })

  test("external finish resolves with TTL", async () => {
    const { reconciler } = setup({ resolvedTtlMs: 20 })
    reconciler.finish("k")
    expect(reconciler.state("k")).toBe("resolved")
    await wait(40)
    expect(reconciler.state("k")).toBe("manual")
    reconciler.dispose()
  })

  test("repeated finish does not extend TTL or notify", async () => {
    const { reconciler, counter } = setup({ resolvedTtlMs: 30 })
    reconciler.finish("k")
    const before = counter.changed
    await wait(20)
    reconciler.finish("k")
    expect(counter.changed).toBe(before)
    await wait(20)
    expect(reconciler.state("k")).toBe("manual")
    reconciler.dispose()
  })

  test("manual failure stays visible and requires manual retry", async () => {
    const { reconciler } = setup()
    await expect(reconciler.respond("k", false, () => Promise.reject(new Error("net")))).rejects.toThrow("net")
    expect(reconciler.state("k")).toBe("manual-failed")
    reconciler.dispose()
  })

  test("synchronous throw in send is treated as failure", async () => {
    const { reconciler } = setup()
    const result = reconciler.respond("k", true, () => {
      throw new Error("sync")
    })
    await expect(result).rejects.toThrow("sync")
    expect(reconciler.state("k")).toBe("auto-failed")
    reconciler.dispose()
  })

  test("automatic failure stays auto-failed, blocks auto retry, allows manual retry", async () => {
    const { reconciler } = setup()
    await expect(reconciler.respond("k", true, () => Promise.reject(new Error("net")))).rejects.toThrow("net")
    expect(reconciler.state("k")).toBe("auto-failed")

    const calls = { count: 0 }
    await expect(
      reconciler.respond("k", true, async () => {
        calls.count++
      }),
    ).rejects.toBeInstanceOf(PermissionAutoRetryError)
    expect(calls.count).toBe(0)
    expect(reconciler.state("k")).toBe("auto-failed")

    const gate = deferred()
    const manual = reconciler.respond("k", false, () => gate.promise)
    expect(reconciler.state("k")).toBe("responding")
    gate.resolve()
    await manual
    expect(reconciler.state("k")).toBe("resolved")
    reconciler.dispose()
  })

  test("a failed manual denial after automatic failure never retries automatically", async () => {
    const { reconciler } = setup()
    await expect(reconciler.respond("k", true, () => Promise.reject(new Error("a")))).rejects.toThrow("a")
    await expect(reconciler.respond("k", false, () => Promise.reject(new Error("b")))).rejects.toThrow("b")
    expect(reconciler.state("k")).toBe("manual-failed")
    await expect(reconciler.respond("k", true, async () => {})).rejects.toBeInstanceOf(PermissionAutoRetryError)
    await reconciler.respond("k", false, async () => {})
    expect(reconciler.state("k")).toBe("resolved")
    reconciler.dispose()
  })

  test("timeout aborts the signal, rejects, and marks failure", async () => {
    const { reconciler } = setup({ timeoutMs: 20 })
    const seen: { signal?: AbortSignal } = {}
    const result = reconciler.respond("k", true, (signal) => {
      seen.signal = signal
      return new Promise<void>(() => {})
    })
    await expect(result).rejects.toBeInstanceOf(PermissionReplyTimeoutError)
    expect(seen.signal?.aborted).toBe(true)
    expect(reconciler.state("k")).toBe("auto-failed")
    reconciler.dispose()
  })

  test("manual timeout requires a manual retry", async () => {
    const { reconciler } = setup({ timeoutMs: 20 })
    await expect(reconciler.respond("k", false, () => new Promise<void>(() => {}))).rejects.toBeInstanceOf(
      PermissionReplyTimeoutError,
    )
    expect(reconciler.state("k")).toBe("manual-failed")
    reconciler.dispose()
  })

  test("late success after timeout is ignored", async () => {
    const { reconciler } = setup({ timeoutMs: 20 })
    const gate = deferred()
    await expect(reconciler.respond("k", true, () => gate.promise)).rejects.toBeInstanceOf(
      PermissionReplyTimeoutError,
    )
    gate.resolve()
    await wait(5)
    expect(reconciler.state("k")).toBe("auto-failed")
    reconciler.dispose()
  })

  test("late result of an old attempt does not affect a newer attempt", async () => {
    const { reconciler } = setup({ timeoutMs: 20 })
    const old = deferred()
    await expect(reconciler.respond("k", true, () => old.promise)).rejects.toBeInstanceOf(PermissionReplyTimeoutError)
    const fresh = deferred()
    const manual = reconciler.respond("k", false, () => fresh.promise)
    old.reject(new Error("late"))
    await wait(5)
    expect(reconciler.state("k")).toBe("responding")
    fresh.resolve()
    await manual
    expect(reconciler.state("k")).toBe("resolved")
    reconciler.dispose()
  })

  test("finish during flight resolves callers, aborts send, and beats late failure", async () => {
    const { reconciler } = setup()
    const gate = deferred()
    const seen: { signal?: AbortSignal } = {}
    const result = reconciler.respond("k", true, (signal) => {
      seen.signal = signal
      return gate.promise
    })
    reconciler.finish("k")
    expect(reconciler.state("k")).toBe("resolved")
    expect(seen.signal?.aborted).toBe(true)
    await result
    gate.reject(new Error("late 404"))
    await wait(5)
    expect(reconciler.state("k")).toBe("resolved")
    reconciler.dispose()
  })

  test("finish after auto failure resolves", async () => {
    const { reconciler } = setup()
    await expect(reconciler.respond("k", true, () => Promise.reject(new Error("x")))).rejects.toThrow("x")
    reconciler.finish("k")
    expect(reconciler.state("k")).toBe("resolved")
    reconciler.dispose()
  })

  test("keys are independent", async () => {
    const { reconciler } = setup()
    const gate = deferred()
    const a = reconciler.respond("dirA:req", true, () => gate.promise)
    expect(reconciler.state("dirB:req")).toBe("manual")
    await reconciler.respond("dirB:req", false, () => Promise.resolve())
    expect(reconciler.state("dirA:req")).toBe("auto-pending")
    gate.resolve()
    await a
    reconciler.dispose()
  })

  test("dispose rejects in-flight, aborts, clears state, and stops notifications", async () => {
    const { reconciler, counter } = setup({ resolvedTtlMs: 10 })
    const seen: { signal?: AbortSignal } = {}
    const gate = deferred()
    const pending = reconciler.respond("a", false, (signal) => {
      seen.signal = signal
      return gate.promise
    })
    reconciler.finish("b")
    const before = counter.changed
    reconciler.dispose()
    await expect(pending).rejects.toBeInstanceOf(PermissionReconcilerDisposedError)
    expect(seen.signal?.aborted).toBe(true)
    expect(reconciler.state("a")).toBe("manual")
    expect(reconciler.state("b")).toBe("manual")

    gate.resolve()
    reconciler.finish("c")
    await wait(20)
    expect(reconciler.state("c")).toBe("manual")
    expect(counter.changed).toBe(before)
    await expect(reconciler.respond("d", false, () => Promise.resolve())).rejects.toBeInstanceOf(
      PermissionReconcilerDisposedError,
    )
    reconciler.dispose()
  })
})
