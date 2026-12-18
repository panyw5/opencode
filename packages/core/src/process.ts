import { Context, Duration, Effect, Fiber, Layer, Schema, Stream } from "effect"
import type { PlatformError } from "effect/PlatformError"
import { ChildProcess } from "effect/unstable/process"
import { ChildProcessSpawner } from "effect/unstable/process/ChildProcessSpawner"
import { CrossSpawnSpawner } from "./cross-spawn-spawner"
import { Log } from "./util/log"

const log = Log.create({ service: "process" })
const DEFAULT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024
const DEFAULT_MAX_ERROR_BYTES = 256 * 1024

export class AppProcessError extends Schema.TaggedErrorClass<AppProcessError>()("AppProcessError", {
  command: Schema.String,
  exitCode: Schema.optional(Schema.Number),
  stderr: Schema.optional(Schema.String),
  outputLimit: Schema.optional(Schema.Number),
  timedOut: Schema.optional(Schema.Boolean),
  cause: Schema.optional(Schema.Defect),
}) {
  override get message() {
    if (this.outputLimit !== undefined) return `Subprocess output exceeded ${this.outputLimit} bytes`
    if (this.timedOut) return "Subprocess timed out"
    if (this.exitCode !== undefined) return `Subprocess exited with code ${this.exitCode}`
    return "Subprocess failed"
  }
}

export interface RunOptions {
  readonly maxOutputBytes?: number
  readonly maxErrorBytes?: number
  // Explicit limits historically returned a flagged prefix. Callers parsing
  // whole records can request failure as soon as the bound is crossed.
  readonly onOutputLimit?: "fail" | "truncate"
  readonly signal?: AbortSignal
  readonly timeout?: Duration.Input
  readonly stdin?: string | Uint8Array | Stream.Stream<Uint8Array, PlatformError>
}

export interface RunStreamOptions {
  readonly signal?: AbortSignal
  readonly includeStderr?: boolean
  readonly okExitCodes?: ReadonlyArray<number>
  readonly maxErrorBytes?: number
  readonly maxLineBytes?: number
}

export interface RunResult {
  readonly command: string
  readonly exitCode: number
  readonly stdout: Buffer
  readonly stderr: Buffer
  readonly stdoutTruncated: boolean
  readonly stderrTruncated: boolean
}

export type Interface = ChildProcessSpawner["Service"] & {
  readonly run: (command: ChildProcess.Command, options?: RunOptions) => Effect.Effect<RunResult, AppProcessError>
  readonly runStream: (
    command: ChildProcess.Command,
    options?: RunStreamOptions,
  ) => Stream.Stream<string, AppProcessError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/AppProcess") {}

export const requireSuccess = (result: RunResult): Effect.Effect<RunResult, AppProcessError> =>
  result.exitCode === 0
    ? Effect.succeed(result)
    : Effect.fail(
        new AppProcessError({
          command: result.command,
          exitCode: result.exitCode,
          stderr: result.stderr.toString("utf8"),
        }),
      )

export const requireExitIn =
  (codes: ReadonlyArray<number>) =>
  (result: RunResult): Effect.Effect<RunResult, AppProcessError> =>
    codes.includes(result.exitCode)
      ? Effect.succeed(result)
      : Effect.fail(
          new AppProcessError({
            command: result.command,
            exitCode: result.exitCode,
            stderr: result.stderr.toString("utf8"),
          }),
        )

const describeCommand = (command: ChildProcess.Command): string => {
  if (command._tag === "StandardCommand") {
    return command.args.length ? `${command.command} ${command.args.join(" ")}` : command.command
  }
  return `${describeCommand(command.left)} | ${describeCommand(command.right)}`
}

const wrapError = (description: string, cause: unknown): AppProcessError =>
  cause instanceof AppProcessError ? cause : new AppProcessError({ command: description, cause })

const abortError = (signal: AbortSignal): Error => {
  const reason = signal.reason
  if (reason instanceof Error) return reason
  const err = new Error("Aborted")
  err.name = "AbortError"
  return err
}

const waitForAbort = (signal: AbortSignal) =>
  Effect.callback<never, Error>((resume) => {
    if (signal.aborted) {
      resume(Effect.fail(abortError(signal)))
      return
    }
    const onabort = () => resume(Effect.fail(abortError(signal)))
    signal.addEventListener("abort", onabort, { once: true })
    return Effect.sync(() => signal.removeEventListener("abort", onabort))
  })

const normalizeStdin = (
  input: string | Uint8Array | Stream.Stream<Uint8Array, PlatformError>,
): Stream.Stream<Uint8Array, PlatformError> =>
  typeof input === "string"
    ? Stream.make(new TextEncoder().encode(input))
    : input instanceof Uint8Array
      ? Stream.make(input)
      : input

const byteLimit = (requested: number | undefined, fallback: number) =>
  requested !== undefined && Number.isSafeInteger(requested) && requested >= 0 ? requested : fallback

const collectStream = (
  stream: Stream.Stream<Uint8Array, PlatformError>,
  maxBytes: number,
  overflow?: () => AppProcessError,
) =>
  Effect.gen(function* () {
    let buffer = Buffer.alloc(0)
    let bytes = 0
    let truncated = false
    yield* Stream.runForEach(stream, (chunk) =>
      Effect.suspend(() => {
        const remaining = maxBytes - bytes
        if (chunk.length > remaining) {
          if (overflow) return Effect.fail(overflow())
          truncated = true
        }
        const size = Math.min(remaining, chunk.length)
        if (size > 0) {
          if (bytes + size > buffer.length) {
            const capacity = Math.min(maxBytes, Math.max(4096, buffer.length * 2, bytes + size))
            const next = Buffer.alloc(capacity)
            buffer.copy(next, 0, 0, bytes)
            buffer = next
          }
          buffer.set(chunk.subarray(0, size), bytes)
          bytes += size
        }
        return Effect.void
      }),
    )
    return { buffer: buffer.subarray(0, bytes), truncated }
  })

const limitLines = (source: Stream.Stream<Uint8Array, PlatformError>, limit: number, description: string) =>
  Stream.suspend(() => {
    let pending = 0
    return source.pipe(
      Stream.mapEffect((chunk) => {
        let start = 0
        while (start < chunk.length) {
          const end = chunk.indexOf(10, start)
          pending += (end === -1 ? chunk.length : end) - start
          if (pending > limit) {
            log.warn("subprocess line exceeded byte limit", { maxBytes: limit })
            return Effect.fail(new AppProcessError({ command: description, outputLimit: limit }))
          }
          if (end === -1) break
          pending = 0
          start = end + 1
        }
        return Effect.succeed(chunk)
      }),
    )
  })

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner

    const runCommand = (command: ChildProcess.Command, options?: RunOptions) => {
      const description = describeCommand(command)
      const maxOutputBytes = byteLimit(options?.maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES)
      const maxErrorBytes = byteLimit(options?.maxErrorBytes, DEFAULT_MAX_ERROR_BYTES)
      const strict =
        (options?.onOutputLimit ?? (options?.maxOutputBytes === undefined ? "fail" : "truncate")) === "fail"
      const collect = Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* spawner.spawn(command)
          const [stdout, stderr, exitCode] = yield* Effect.all(
            [
              collectStream(
                handle.stdout,
                maxOutputBytes,
                strict
                  ? () => {
                      log.warn("subprocess stdout exceeded byte limit", { maxBytes: maxOutputBytes })
                      return new AppProcessError({ command: description, outputLimit: maxOutputBytes })
                    }
                  : undefined,
              ),
              collectStream(handle.stderr, maxErrorBytes),
              handle.exitCode,
            ],
            { concurrency: "unbounded" },
          )
          if (stdout.truncated) log.debug("subprocess stdout truncated", { maxBytes: maxOutputBytes })
          if (stderr.truncated) log.debug("subprocess stderr truncated", { maxBytes: maxErrorBytes })
          return {
            command: description,
            exitCode,
            stdout: stdout.buffer,
            stderr: stderr.buffer,
            stdoutTruncated: stdout.truncated,
            stderrTruncated: stderr.truncated,
          } satisfies RunResult
        }),
      )
      const timed =
        options?.timeout !== undefined
          ? Effect.timeoutOrElse(collect, {
              duration: options.timeout,
              orElse: () =>
                Effect.suspend(() => {
                  log.warn("subprocess timed out", {
                    timeoutMs: Duration.toMillis(Duration.fromInputUnsafe(options.timeout!)),
                  })
                  return Effect.fail(
                    new AppProcessError({ command: description, timedOut: true, cause: new Error("Timed out") }),
                  )
                }),
            })
          : collect
      const aborted = options?.signal
        ? timed.pipe(
            Effect.raceFirst(
              waitForAbort(options.signal).pipe(Effect.mapError((cause) => wrapError(description, cause))),
            ),
          )
        : timed
      return aborted.pipe(Effect.catch((cause) => Effect.fail(wrapError(description, cause))))
    }

    const run = Effect.fn("AppProcess.run")(function* (command: ChildProcess.Command, options?: RunOptions) {
      if (options?.stdin === undefined) return yield* runCommand(command, options)
      if (command._tag !== "StandardCommand") {
        return yield* new AppProcessError({
          command: describeCommand(command),
          cause: new Error("stdin option only supports StandardCommand; received PipedCommand"),
        })
      }
      const next = ChildProcess.make(command.command, command.args, {
        ...command.options,
        stdin: normalizeStdin(options.stdin),
      })
      return yield* runCommand(next, options)
    })

    const runStream = (
      command: ChildProcess.Command,
      options?: RunStreamOptions,
    ): Stream.Stream<string, AppProcessError> => {
      const description = describeCommand(command)
      const okExitCodes = options?.okExitCodes
      const built: Stream.Stream<string, AppProcessError | PlatformError> = Stream.unwrap(
        Effect.gen(function* () {
          const handle = yield* spawner.spawn(command)
          const stderrFiber = yield* Effect.forkScoped(
            collectStream(handle.stderr, byteLimit(options?.maxErrorBytes, DEFAULT_MAX_ERROR_BYTES)).pipe(
              Effect.map((x) => x.buffer.toString("utf8")),
            ),
          )
          const source = options?.includeStderr === true ? handle.all : handle.stdout
          const lines = limitLines(
            source,
            byteLimit(options?.maxLineBytes, DEFAULT_MAX_OUTPUT_BYTES),
            description,
          ).pipe(
            Stream.decodeText,
            Stream.splitLines,
            Stream.filter((line) => line.length > 0),
          )
          const tail = Stream.unwrap(
            Effect.gen(function* () {
              const code = yield* handle.exitCode
              if (okExitCodes && okExitCodes.length > 0 && !okExitCodes.includes(code)) {
                const stderr = yield* Fiber.join(stderrFiber)
                return Stream.fail(new AppProcessError({ command: description, exitCode: code, stderr }))
              }
              return Stream.empty
            }),
          )
          return Stream.concat(lines, tail) as Stream.Stream<string, AppProcessError | PlatformError>
        }),
      )
      const mapped = built.pipe(
        Stream.catch((cause): Stream.Stream<string, AppProcessError> => Stream.fail(wrapError(description, cause))),
      )
      if (!options?.signal) return mapped
      const signal = options.signal
      return mapped.pipe(
        Stream.interruptWhen(waitForAbort(signal).pipe(Effect.mapError((cause) => wrapError(description, cause)))),
      )
    }

    return Service.of({ ...spawner, run, runStream })
  }),
)

export const defaultLayer = layer.pipe(Layer.provide(CrossSpawnSpawner.defaultLayer))

export * as AppProcess from "./process"
