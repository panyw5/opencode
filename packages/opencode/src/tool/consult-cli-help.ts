import { Effect, Stream } from "effect"
import { ChildProcess } from "effect/unstable/process"
import type { ChildProcessSpawner } from "effect/unstable/process/ChildProcessSpawner"

export const CLI_HELP_TIMEOUT_MS = 5_000

export function cliHelpOptions(help: string): string {
  // Examples and descriptions can mention flags that are unavailable in this invocation.
  const lines = help.replace(/\u001b\[[0-9;]*m/g, "")
  const options = lines.matchAll(/^[\t ]*(?:-\w,?[\t ]+)?(--[a-z][a-z0-9-]*)(?=[\t =<,\[]|$)/gm)
  return Array.from(options, (match) => match[1]).join("\n")
}

export const probeCliHelp = Effect.fnUntraced(function* (
  spawner: ChildProcessSpawner["Service"],
  input: { binary: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv },
) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(input.binary, [...input.args, "--help"], {
          cwd: input.cwd,
          env: input.env,
          extendEnv: true,
          stdin: "ignore",
          forceKillAfter: "1 second",
        }),
      )
      return yield* Effect.all(
        {
          code: handle.exitCode,
          stdout: Stream.mkString(Stream.decodeText(handle.stdout)),
          stderr: Stream.mkString(Stream.decodeText(handle.stderr)),
        },
        { concurrency: "unbounded" },
      )
    }),
  ).pipe(
    Effect.map(({ code, stdout, stderr }) => {
      if (code === 0) return { kind: "success" as const, help: `${stdout}\n${stderr}` }
      const diagnostic = stderr.trim().slice(0, 1000)
      return { kind: "failed" as const, detail: `exit code ${code}${diagnostic ? `: ${diagnostic}` : ""}` }
    }),
    Effect.catch((error) => Effect.succeed({ kind: "failed" as const, detail: error.message })),
    Effect.timeoutOrElse({
      duration: `${CLI_HELP_TIMEOUT_MS} millis`,
      orElse: () => Effect.succeed({ kind: "timeout" as const }),
    }),
  )
})
