import { describe, expect } from "bun:test"
import { Effect, Exit, Layer } from "effect"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { Agent } from "@/agent/agent"
import { Session } from "@/session/session"
import { Permission } from "@/permission"
import {
  buildWorkerKickoff,
  classifyMathWorkerDispatch,
  advanceMathWorkerProgress,
  completedWorkerFactId,
  discoverMathWorkers,
  ensureMathWorker,
  isInfraBlockedReason,
  latestAcceptedFactId,
  mathWorkerTaskFingerprint,
  MAX_MATH_WORKER_NO_PROGRESS_ROUNDS,
  MAX_MATH_WORKER_VERIFIER_ERROR_STREAK,
  MAX_WORKER_PROBLEM_STATEMENT_CHARS,
  readMathWorkerTask,
  readProblemStatement,
  startMathWorker,
  statusMathWorker,
  stopMathWorker,
  updateMathWorkerTask,
  workerMcpConfig,
  workerRoundSignals,
  writeHeartbeat,
} from "@/math/worker"
import { patchWorker, readSwarm, writeSwarm } from "@/math/swarm"
import { mathRoot } from "@/math/layout"
import { testEffect } from "../lib/effect"
import { TestInstance } from "../fixture/fixture"
import path from "path"
import { MessageV2 } from "@/session/message-v2"
import { MessageID, SessionID } from "@/session/schema"
import { ModelID, ProviderID } from "@/provider/schema"
import { InstanceState } from "@/effect/instance-state"
import { InstanceRef } from "@/effect/instance-ref"
import { ProjectLocation } from "@/project/location"
import { readMathProblemIdentity } from "@/math/identity"
import { resolveMathWorkerBootstrap } from "@/math/workspace"

const it = testEffect(Layer.mergeAll(Agent.defaultLayer, Session.defaultLayer))

const PROBLEM_SEED = [
  "Let E_k[phi,theta](q) denote the twisted Eisenstein series defined by the Lambert series",
  "  -B_k(lambda)/k! + (1/(k-1)!) sum_{r>=0} (r+lambda)^(k-1) theta^-1 q^(r+lambda) / (1 - theta^-1 q^(r+lambda))",
  "  + ((-1)^k/(k-1)!) sum_{r>=1} (r-lambda)^(k-1) theta q^(r-lambda) / (1 - theta q^(r-lambda)),",
  "with q = e^(2*pi*i*tau), |q| < 1, theta a nonzero complex number, phi = e^(2*pi*i*lambda),",
  "and the convention E_0[phi,theta] = -1. Prove the stated polynomial identity among E_2, E_4, E_6, E_8.",
].join("\n")

function seedProblem(directory: string, project: string): string {
  const dir = mathRoot(directory, project)
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, "PROBLEM.md"), `${PROBLEM_SEED}\n`)
  return dir
}

describe("math.worker", () => {
  it.instance("start records swarm.json without blocking on the child", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const parent = yield* sessions.create({ title: "orch", agent: "math-orchestrator" })
      seedProblem(parent.directory, parent.id)
      const test = yield* TestInstance
      const spawned: string[][] = []
      const spawnedEnv: Array<NodeJS.ProcessEnv | undefined> = []
      const spawnedCwd: string[] = []
      const result = yield* startMathWorker({
        parentSessionID: parent.id,
        title: "lemma-slice",
        task: "# prove the rank obstruction\n",
        model: "test/prover",
        verifierModel: "test/verifier",
        variant: "xhigh",
        spawn: (input) => {
          spawned.push(input.argv)
          spawnedEnv.push(input.env)
          spawnedCwd.push(input.cwd)
          return { pid: 987_654_321 }
        },
      })
      expect(result.state).toBe("running")
      expect(result.pid).toBe(987_654_321)
      expect(result.sessionID.startsWith("ses")).toBe(true)
      expect(spawned[0]?.join(" ")).toContain("math worker")
      expect(spawned[0]?.join(" ")).toContain(result.sessionID)
      expect(spawned[0]?.join(" ")).not.toContain("--owner-dir")
      expect(spawned[0]?.join(" ")).not.toContain("--project-dir")
      expect(spawned[0]?.join(" ")).not.toContain("--dir")
      expect(spawned[0]?.join(" ")).toContain("--model test/prover --variant xhigh")
      expect(spawnedEnv[0]?.OPENCODE_CONFIG_CONTENT).toContain('"math-truth"')
      expect(spawnedEnv[0]?.OPENCODE_CONFIG_CONTENT).toContain('"worker"')
      expect(spawnedEnv[0]?.OPENCODE_CONFIG_CONTENT).toContain('"OPENCODE_MATH_VERIFY_MODEL":"test/verifier"')

      const projectDir = mathRoot(test.directory, parent.id)
      expect(projectDir).toContain(path.join(".math", "problems"))
      const workerSession = yield* sessions.get(SessionID.make(result.sessionID))
      expect(workerSession.directory).toBe(projectDir)
      const bootstrap = resolveMathWorkerBootstrap(result.sessionID)
      expect(bootstrap).toMatchObject({
        workerSessionID: result.sessionID,
        parentSessionID: parent.id,
        ownerProjectID: parent.projectID,
        problemDirectory: projectDir,
        runtimeDirectory: projectDir,
        problemID: parent.id,
      })
      expect(() => resolveMathWorkerBootstrap(result.sessionID, mathRoot(test.directory, "wrong-problem"))).toThrow()
      expect(workerSession.projectID).toBe(parent.projectID)
      expect(ProjectLocation.getByID(workerSession.locationID!)?.projectID).toBe(parent.projectID)
      expect(ProjectLocation.getByDirectory(projectDir)).toBeUndefined()
      expect(readMathProblemIdentity(projectDir)).toMatchObject({
        ownerProjectID: parent.projectID,
        ownerDirectory: parent.directory,
        orchestratorSessionID: parent.id,
      })
      expect(workerSession.path).toBe(path.relative(test.directory, projectDir).replaceAll("\\", "/"))
      expect(spawnedCwd).toEqual([projectDir])
      expect(spawnedEnv[0]?.OPENCODE_MATH_WORKSPACE).toBe(projectDir)
      const swarm = readSwarm(projectDir)
      expect(swarm.workers[result.sessionID]?.pid).toBe(987_654_321)
      expect(swarm.workers[result.sessionID]?.parentSessionID).toBe(parent.id)
      expect(swarm.workers[result.sessionID]?.model).toBe("test/prover")
      expect(swarm.workers[result.sessionID]?.variant).toBe("xhigh")
      expect(swarm.verifierModel).toBe("test/verifier")

      const rows = statusMathWorker({ projectDir, parentSessionID: parent.id })
      expect(rows.some((r) => r.sessionID === result.sessionID)).toBe(true)

      const stopped = stopMathWorker({ projectDir, sessionID: result.sessionID })
      expect(stopped.state).not.toBe("missing")
    }),
  )

  it.instance("heartbeat appends a synthetic text part", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const session = yield* sessions.create({ title: "hb", agent: "math-worker" })
      const test = yield* TestInstance
      const projectDir = mathRoot(test.directory, path.basename(test.directory) || "default")
      yield* writeHeartbeat({ sessionID: session.id, round: 1, projectDir })
      const msgs = yield* sessions.messages({ sessionID: session.id })
      expect(msgs.length).toBeGreaterThan(0)
      const text = msgs.flatMap((m) => m.parts).find((p) => p.type === "text" && "text" in p)
      expect(text && text.type === "text" ? text.text : "").toContain("heartbeat round=1")
    }),
  )

  it.instance("migrates a legacy worker session cwd without changing its parent project", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const ctx = yield* InstanceState.context
      const parent = yield* sessions.create({ title: "orch", agent: "math-orchestrator" })
      seedProblem(parent.directory, parent.id)
      const worker = yield* sessions.create({ title: "legacy worker", agent: "math-worker", parentID: parent.id })
      const projectDir = mathRoot(ctx.directory, parent.id)

      const relocated = yield* sessions
        .relocate(worker.id, { preserveProject: true })
        .pipe(Effect.provideService(InstanceRef, { ...ctx, directory: projectDir }))

      expect(relocated.directory).toBe(projectDir)
      expect(relocated.projectID).toBe(parent.projectID)
      expect(relocated.parentID).toBe(parent.id)
      expect(relocated.path).toBe(worker.path)
    }),
  )

  it.instance("heartbeat preserves stopping state after a stop marker exists", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const parent = yield* sessions.create({ title: "orch", agent: "math-orchestrator" })
      seedProblem(parent.directory, parent.id)
      const started = yield* startMathWorker({
        parentSessionID: parent.id,
        title: "stopping-heartbeat",
        task: "# stop now",
        spawn: () => ({ pid: 987_654_321 }),
      })
      stopMathWorker({ projectDir: started.projectDir, sessionID: started.sessionID })

      yield* writeHeartbeat({ sessionID: SessionID.make(started.sessionID), round: 2, projectDir: started.projectDir })

      expect(readSwarm(started.projectDir).workers[started.sessionID]?.state).toBe("stopping")
    }),
  )

  it.instance("worker kickoff carries task and truth contract", () =>
    Effect.gen(function* () {
      const prompt = buildWorkerKickoff({ task: "Prove lemma L", round: 3, generation: 2, taskFingerprint: "abc" })
      expect(prompt).toContain("round 3")
      expect(prompt).toContain("generation: 2")
      expect(prompt).toContain("TASK fingerprint: abc")
      expect(prompt).toContain("Prove lemma L")
      expect(prompt).toContain("fact_submit")
      expect(prompt).toContain("MATH_WORKER_TASK_COMPLETE")
      expect(prompt).toContain("Markdown `$...$` for inline math")
      expect(prompt).toContain("Never use `\\(...\\)` or `\\[...\\]` delimiters")
      expect(prompt).toContain("\\mathbb{C}")
      expect(prompt).not.toContain("# Problem statement")

      const withProblem = buildWorkerKickoff({
        task: "Prove lemma L from the theta route",
        round: 3,
        problemStatement: "E_k[bmatrix](tau) := -B_k(lambda)/k! + ...",
      })
      expect(withProblem).toContain("# Problem statement")
      expect(withProblem).toContain("E_k[bmatrix](tau) := -B_k(lambda)/k! + ...")
      expect(withProblem.indexOf("# Problem statement")).toBeLessThan(withProblem.indexOf("# Assigned TASK"))
      expect(withProblem).toContain("# Assigned TASK\nProve lemma L from the theta route")

      const config = JSON.parse(
        workerMcpConfig({
          projectDir: "/tmp/math",
          workspace: "/tmp/work",
          sessionID: "ses_test",
          ownerDirectory: "/tmp/owner",
          ownerProjectID: "project-owner",
          verifierModel: "test/verifier",
        }),
      )
      expect(config.mcp["math-truth"].command.join(" ")).toContain("math mcp --role worker")
      expect(config.mcp["math-truth"].environment.OPENCODE_MATH_WORKSPACE).toBe("/tmp/work")
      expect(config.mcp["math-truth"].environment.OPENCODE_MATH_OWNER_DIRECTORY).toBe("/tmp/owner")
      expect(config.mcp["math-truth"].environment.OPENCODE_MATH_OWNER_PROJECT_ID).toBe("project-owner")
      expect(config.mcp["math-truth"].environment.OPENCODE_MATH_VERIFY_MODEL).toBe("test/verifier")
      expect(config.agent["math-worker"].permission.external_directory).toBe("deny")
    }),
  )

  it.instance("reads the problem statement from PROBLEM.md for worker kickoffs", () =>
    Effect.gen(function* () {
      const dir = mkdtempSync(path.join(tmpdir(), "math-problem-"))
      try {
        expect(readProblemStatement(dir)).toBeUndefined()

        writeFileSync(path.join(dir, "PROBLEM.md"), "\n  The twisted Eisenstein series E_k is defined by ...\n\n")
        expect(readProblemStatement(dir)).toBe("The twisted Eisenstein series E_k is defined by ...")

        writeFileSync(path.join(dir, "PROBLEM.md"), "x".repeat(MAX_WORKER_PROBLEM_STATEMENT_CHARS + 10))
        const truncated = readProblemStatement(dir)
        expect(truncated).toBeDefined()
        expect(truncated!.length).toBeGreaterThan(MAX_WORKER_PROBLEM_STATEMENT_CHARS)
        expect(truncated).toContain(`truncated at ${MAX_WORKER_PROBLEM_STATEMENT_CHARS} characters`)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }),
  )

  it.instance("extracts the latest accepted fact id from tool parts", () =>
    Effect.gen(function* () {
      const messages = [
        {
          info: {},
          parts: [
            {
              type: "tool",
              tool: "math-truth_fact_submit",
              state: { status: "completed", output: '{"accepted":true,"fact_id":"abc123"}' },
            },
          ],
        },
      ] as unknown as MessageV2.WithParts[]
      expect(latestAcceptedFactId(messages)).toBe("abc123")
    }),
  )

  it.instance("accepts a worker completion marker only with a verified fact", () =>
    Effect.gen(function* () {
      const message = {
        info: { role: "assistant" },
        parts: [{ type: "text", text: "Proof complete.\nMATH_WORKER_TASK_COMPLETE" }],
      } as unknown as MessageV2.WithParts
      expect(completedWorkerFactId(message, "fact123")).toBe("fact123")
      expect(completedWorkerFactId(message, undefined)).toBeUndefined()

      const partial = {
        info: { role: "assistant" },
        parts: [{ type: "text", text: "MATH_WORKER_TASK_COMPLETE is not justified yet." }],
      } as unknown as MessageV2.WithParts
      expect(completedWorkerFactId(partial, "fact123")).toBeUndefined()
    }),
  )

  it.instance("classifies verifier errors and accepted facts from a worker round", () =>
    Effect.gen(function* () {
      const message = {
        info: { role: "assistant" },
        parts: [
          {
            type: "tool",
            tool: "math-truth_fact_submit",
            state: { status: "completed", output: '{"accepted":false,"verdict":"error","error":"offline"}' },
          },
          {
            type: "tool",
            tool: "math-truth_fact_submit",
            state: { status: "completed", output: '{"accepted":true,"fact_id":"fact-1","verdict":"correct"}' },
          },
        ],
      } as unknown as MessageV2.WithParts
      expect(workerRoundSignals(message)).toEqual({
        submissions: 2,
        verificationErrors: 1,
        acceptedFactId: "fact-1",
      })
      expect(workerRoundSignals([message])).toEqual({
        submissions: 2,
        verificationErrors: 1,
        acceptedFactId: "fact-1",
      })
      expect(mathWorkerTaskFingerprint(" prove L \n")).toBe(mathWorkerTaskFingerprint("prove L"))
    }),
  )

  it.instance("blocks repeated verifier errors and resets no-progress on meaningful change", () =>
    Effect.gen(function* () {
      const error = advanceMathWorkerProgress({
        previousTaskFingerprint: "task",
        taskFingerprint: "task",
        previousFactId: undefined,
        factId: undefined,
        noProgressRounds: MAX_MATH_WORKER_VERIFIER_ERROR_STREAK - 1,
        verificationErrorStreak: MAX_MATH_WORKER_VERIFIER_ERROR_STREAK - 1,
        verificationErrors: 1,
      })
      expect(error.blockedReason).toBe(`verifier-error-streak:${MAX_MATH_WORKER_VERIFIER_ERROR_STREAK}`)

      const stalled = advanceMathWorkerProgress({
        previousTaskFingerprint: "task",
        taskFingerprint: "task",
        previousFactId: "fact-1",
        factId: "fact-1",
        noProgressRounds: MAX_MATH_WORKER_NO_PROGRESS_ROUNDS - 1,
        verificationErrorStreak: 0,
        verificationErrors: 1,
      })
      expect(stalled.blockedReason).toBe(`no-progress-rounds:${MAX_MATH_WORKER_NO_PROGRESS_ROUNDS}`)

      const advanced = advanceMathWorkerProgress({
        previousTaskFingerprint: "task",
        taskFingerprint: "revised-task",
        previousFactId: "fact-1",
        factId: "fact-2",
        noProgressRounds: 7,
        verificationErrorStreak: 2,
        verificationErrors: 1,
      })
      expect(advanced.noProgressRounds).toBe(0)
      expect(advanced.verificationErrorStreak).toBe(0)
      expect(advanced.blockedReason).toBeUndefined()
    }),
  )

  it.instance("ends one unchanged dispatch for parent takeover instead of repeating the TASK", () =>
    Effect.gen(function* () {
      expect(
        classifyMathWorkerDispatch({
          superseded: false,
          submissions: 0,
          verificationErrors: 0,
        }),
      ).toEqual({ kind: "blocked", reason: "round-ended-without-current-fact" })
      expect(
        classifyMathWorkerDispatch({
          superseded: false,
          submissions: 2,
          verificationErrors: 2,
        }),
      ).toEqual({ kind: "blocked", reason: "verifier-errors:2" })
      expect(
        classifyMathWorkerDispatch({
          superseded: false,
          submissions: 2,
          verificationErrors: 0,
          acceptedFactId: "fact-accepted-this-round",
        }),
      ).toEqual({ kind: "blocked", reason: "accepted-fact-not-task-complete" })
      expect(
        classifyMathWorkerDispatch({
          completedFactId: "fact-current-round",
          superseded: false,
          submissions: 1,
          verificationErrors: 0,
        }),
      ).toEqual({ kind: "completed" })
      expect(
        classifyMathWorkerDispatch({
          superseded: true,
          submissions: 1,
          verificationErrors: 0,
        }),
      ).toEqual({ kind: "superseded" })
    }),
  )

  it.instance("ensure restarts the same durable session without creating a child", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const parent = yield* sessions.create({ title: "orch", agent: "math-orchestrator" })
      seedProblem(parent.directory, parent.id)
      const test = yield* TestInstance
      const started = yield* startMathWorker({
        parentSessionID: parent.id,
        title: "restartable",
        task: "# Continue the proof",
        model: "test/original",
        variant: "high",
        spawn: () => ({ pid: 424242 }),
      })
      const before = yield* sessions.children(parent.id)
      let restartArgv: string[] = []
      const ensured = yield* ensureMathWorker({
        sessionID: SessionID.make(started.sessionID),
        projectDir: started.projectDir,
        spawn: (input) => {
          restartArgv = input.argv
          return { pid: 525252 }
        },
      })
      const after = yield* sessions.children(parent.id)
      expect(ensured.restarted).toBe(true)
      expect(ensured.sessionID).toBe(started.sessionID)
      expect(ensured.previousPid).toBe(424242)
      expect(ensured.pid).toBe(525252)
      expect(restartArgv.join(" ")).toContain("--model test/original --variant high")
      expect(restartArgv.join(" ")).toContain("--generation 2")
      expect(after.map((child) => child.id)).toEqual(before.map((child) => child.id))
      expect(readSwarm(started.projectDir).workers[started.sessionID]?.pid).toBe(525252)
      expect(readSwarm(started.projectDir).workers[started.sessionID]?.model).toBe("test/original")
      expect(test.directory).toBeTruthy()
    }),
  )

  it.instance("discover reconnects durable children when swarm roster is missing", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const parent = yield* sessions.create({ title: "orch", agent: "math-orchestrator" })
      seedProblem(parent.directory, parent.id)
      const started = yield* startMathWorker({
        parentSessionID: parent.id,
        title: "discoverable",
        task: "# Durable task",
        spawn: () => ({ pid: 434343 }),
      })
      writeSwarm(started.projectDir, { projectDir: started.projectDir, workers: {} })
      const rows = yield* discoverMathWorkers({ projectDir: started.projectDir, parentSessionID: parent.id })
      expect(rows).toHaveLength(1)
      expect(rows[0]?.sessionID).toBe(started.sessionID)
      expect(rows[0]?.state).toBe("missing")
      expect(rows[0]?.attachable).toBe(true)
      expect(rows[0]?.restartable).toBe(true)
    }),
  )

  it.instance("discovery leaves the interrupted reply intact until a verified worker restart", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const parent = yield* sessions.create({ title: "orch", agent: "math-orchestrator" })
      seedProblem(parent.directory, parent.id)
      const started = yield* startMathWorker({
        parentSessionID: parent.id,
        title: "dead-worker",
        task: "# Continue until stopped",
        spawn: () => ({ pid: 987_654_321 }),
      })
      const user = yield* sessions.updateMessage({
        id: MessageID.ascending(),
        sessionID: SessionID.make(started.sessionID),
        role: "user",
        time: { created: Date.now() },
        agent: "math-worker",
        model: { providerID: ProviderID.make("test"), modelID: ModelID.make("test-model") },
      })
      const assistant = yield* sessions.updateMessage({
        id: MessageID.ascending(),
        sessionID: SessionID.make(started.sessionID),
        parentID: user.id,
        role: "assistant",
        mode: "math-worker",
        agent: "math-worker",
        path: { cwd: "/tmp", root: "/tmp" },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: ModelID.make("test-model"),
        providerID: ProviderID.make("test"),
        time: { created: Date.now() },
      } satisfies MessageV2.Assistant)

      const rows = yield* discoverMathWorkers({ projectDir: started.projectDir, parentSessionID: parent.id })
      expect(rows[0]).toMatchObject({ sessionID: started.sessionID, alive: false, state: "dead" })

      const before = yield* sessions.messages({ sessionID: user.sessionID })
      expect(before.find((item) => item.info.id === assistant.id)?.info.time.completed).toBeUndefined()
      yield* ensureMathWorker({
        sessionID: user.sessionID,
        projectDir: started.projectDir,
        spawn: () => ({ pid: 987_654_322 }),
      })

      const messages = yield* sessions.messages({ sessionID: SessionID.make(started.sessionID) })
      const finalized = messages.find((message) => message.info.id === assistant.id)
      expect(finalized?.info.role).toBe("assistant")
      if (!finalized || finalized.info.role !== "assistant") return
      expect(finalized.info.time.completed).toBeNumber()
      expect(finalized.info.error?.name).toBe("MessageAbortedError")

      yield* discoverMathWorkers({ projectDir: started.projectDir, parentSessionID: parent.id })
      const afterRefresh = yield* sessions.messages({ sessionID: SessionID.make(started.sessionID) })
      const unchanged = afterRefresh.find((message) => message.info.id === assistant.id)
      expect(unchanged?.info.time.completed).toBe(finalized.info.time.completed)
    }),
  )

  it.instance("ensure refuses to override a deliberate stop marker", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const parent = yield* sessions.create({ title: "orch", agent: "math-orchestrator" })
      seedProblem(parent.directory, parent.id)
      const started = yield* startMathWorker({
        parentSessionID: parent.id,
        title: "stopped",
        task: "# Do not restart",
        spawn: () => ({ pid: 987_654_321 }),
      })
      stopMathWorker({ projectDir: started.projectDir, sessionID: started.sessionID })
      const exit = yield* Effect.exit(
        ensureMathWorker({
          sessionID: SessionID.make(started.sessionID),
          projectDir: started.projectDir,
          spawn: () => ({ pid: 565656 }),
        }),
      )
      expect(Exit.isFailure(exit)).toBe(true)
      expect(readSwarm(started.projectDir).workers[started.sessionID]?.pid).toBe(987_654_321)
    }),
  )

  it.instance("explicit re-enable clears the stop marker and restarts the durable dead worker", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const parent = yield* sessions.create({ title: "orch", agent: "math-orchestrator" })
      seedProblem(parent.directory, parent.id)
      const started = yield* startMathWorker({
        parentSessionID: parent.id,
        title: "re-enable",
        task: "# Resume this task",
        spawn: () => ({ pid: 987_654_321 }),
      })
      stopMathWorker({ projectDir: started.projectDir, sessionID: started.sessionID })
      expect(statusMathWorker({ projectDir: started.projectDir })[0]?.stopRequested).toBe(true)

      const ensured = yield* ensureMathWorker({
        sessionID: SessionID.make(started.sessionID),
        projectDir: started.projectDir,
        reEnable: true,
        spawn: () => ({ pid: 575757 }),
      })

      expect(ensured.restarted).toBe(true)
      expect(ensured.pid).toBe(575757)
      expect(statusMathWorker({ projectDir: started.projectDir })[0]?.stopRequested).toBe(false)
    }),
  )

  it.instance("reads and atomically updates the next-round TASK", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const parent = yield* sessions.create({ title: "orch", agent: "math-orchestrator" })
      seedProblem(parent.directory, parent.id)
      const started = yield* startMathWorker({
        parentSessionID: parent.id,
        title: "task-edit",
        task: "# Original direction",
        spawn: () => ({ pid: 585858 }),
      })
      expect(readMathWorkerTask(started.projectDir, started.sessionID).task).toContain("Original direction")

      const updated = updateMathWorkerTask(started.projectDir, started.sessionID, "# New direction\nProve lemma B.")
      expect(updated.task).toBe("# New direction\nProve lemma B.\n")
      expect(statusMathWorker({ projectDir: started.projectDir })[0]).toMatchObject({
        taskPreview: "# New direction Prove lemma B.",
      })
      expect(() => updateMathWorkerTask(started.projectDir, started.sessionID, "   ")).toThrow("TASK cannot be empty")
    }),
  )

  it.instance("requires a substantive TASK revision before retrying a blocked lane", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const parent = yield* sessions.create({ title: "orch", agent: "math-orchestrator" })
      seedProblem(parent.directory, parent.id)
      const started = yield* startMathWorker({
        parentSessionID: parent.id,
        title: "blocked",
        task: "# Original blocked direction",
        spawn: () => ({ pid: 987_654_321 }),
      })
      const fingerprint = mathWorkerTaskFingerprint("# Original blocked direction")
      patchWorker(started.projectDir, started.sessionID, {
        state: "blocked",
        blockedTaskFingerprint: fingerprint,
        blockedReason: "round-ended-without-current-fact",
      })

      expect(statusMathWorker({ projectDir: started.projectDir })[0]?.restartable).toBe(false)
      const unchanged = yield* Effect.exit(
        ensureMathWorker({
          sessionID: SessionID.make(started.sessionID),
          projectDir: started.projectDir,
          spawn: () => ({ pid: 595959 }),
        }),
      )
      expect(Exit.isFailure(unchanged)).toBe(true)

      updateMathWorkerTask(started.projectDir, started.sessionID, "# Revised direction\nUse a new dependency.")
      expect(statusMathWorker({ projectDir: started.projectDir })[0]?.restartable).toBe(true)
      const restarted = yield* ensureMathWorker({
        sessionID: SessionID.make(started.sessionID),
        projectDir: started.projectDir,
        spawn: () => ({ pid: 595959 }),
      })
      expect(restarted.restarted).toBe(true)
      expect(readSwarm(started.projectDir).workers[started.sessionID]?.generation).toBe(2)
    }),
  )

  it.instance("allows bounded unchanged retries for infrastructure blocks only", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const parent = yield* sessions.create({ title: "orch", agent: "math-orchestrator" })
      seedProblem(parent.directory, parent.id)
      const started = yield* startMathWorker({
        parentSessionID: parent.id,
        title: "infra",
        task: "# Stable TASK",
        spawn: () => ({ pid: 987_654_321 }),
      })
      const fingerprint = mathWorkerTaskFingerprint("# Stable TASK")
      expect(isInfraBlockedReason("verifier-errors:2")).toBe(true)
      expect(isInfraBlockedReason("worker-round-failed")).toBe(true)
      expect(isInfraBlockedReason("submission-not-accepted")).toBe(false)
      expect(isInfraBlockedReason("round-ended-without-current-fact")).toBe(false)

      const patchBlocked = (reason: string, streak: number) =>
        patchWorker(started.projectDir, started.sessionID, {
          state: "blocked",
          blockedTaskFingerprint: fingerprint,
          blockedReason: reason,
          verificationErrorStreak: streak,
        })

      patchBlocked("verifier-errors:1", 1)
      expect(statusMathWorker({ projectDir: started.projectDir })[0]?.restartable).toBe(true)
      const retried = yield* ensureMathWorker({
        sessionID: SessionID.make(started.sessionID),
        projectDir: started.projectDir,
        spawn: () => ({ pid: 595959 }),
      })
      expect(retried.restarted).toBe(true)
      expect(readSwarm(started.projectDir).workers[started.sessionID]?.verificationErrorStreak).toBe(2)

      patchBlocked("verifier-errors:1", MAX_MATH_WORKER_VERIFIER_ERROR_STREAK)
      expect(statusMathWorker({ projectDir: started.projectDir })[0]?.restartable).toBe(false)
      const exhausted = yield* Effect.exit(
        ensureMathWorker({
          sessionID: SessionID.make(started.sessionID),
          projectDir: started.projectDir,
          spawn: () => ({ pid: 595959 }),
        }),
      )
      expect(Exit.isFailure(exhausted)).toBe(true)

      patchBlocked("submission-not-accepted", 0)
      expect(statusMathWorker({ projectDir: started.projectDir })[0]?.restartable).toBe(false)
      const contentBlocked = yield* Effect.exit(
        ensureMathWorker({
          sessionID: SessionID.make(started.sessionID),
          projectDir: started.projectDir,
          spawn: () => ({ pid: 595959 }),
        }),
      )
      expect(Exit.isFailure(contentBlocked)).toBe(true)
    }),
  )

  it.instance("start fails without a usable PROBLEM.md or with a pointer TASK", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const parent = yield* sessions.create({ title: "orch", agent: "math-orchestrator" })
      const test = yield* TestInstance

      const missing = yield* Effect.exit(
        startMathWorker({
          parentSessionID: parent.id,
          title: "no-problem",
          task: "prove L",
          spawn: () => ({ pid: 1 }),
        }),
      )
      expect(Exit.isFailure(missing)).toBe(true)
      expect((yield* sessions.children(parent.id)).length).toBe(0)

      seedProblem(test.directory, parent.id)
      const pointerTask = yield* Effect.exit(
        startMathWorker({
          parentSessionID: parent.id,
          title: "pointer",
          task: "Start from @Eisenstein series identities.md and prove the identity.",
          spawn: () => ({ pid: 1 }),
        }),
      )
      expect(Exit.isFailure(pointerTask)).toBe(true)
      expect((yield* sessions.children(parent.id)).length).toBe(0)
    }),
  )

  it.instance("start stages problem and references into the workspace and refuses conflicts", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const parent = yield* sessions.create({ title: "orch", agent: "math-orchestrator" })
      const sourceDir = mkdtempSync(path.join(tmpdir(), "math-refs-"))
      try {
        const reference = path.join(sourceDir, "identities.md")
        writeFileSync(reference, "# Twisted Eisenstein identities\nE_2 E_6 = ...")

        const started = yield* startMathWorker({
          parentSessionID: parent.id,
          title: "staged",
          task: "Prove lemma L using the staged identities.",
          problem: PROBLEM_SEED,
          references: [reference],
          referenceRoots: [sourceDir],
          spawn: () => ({ pid: 987654321 }),
        })
        const projectDir = started.projectDir
        expect(readFileSync(path.join(projectDir, "PROBLEM.md"), "utf8").trim()).toBe(PROBLEM_SEED)
        expect(readFileSync(path.join(projectDir, "references", "identities.md"), "utf8")).toContain(
          "Twisted Eisenstein identities",
        )
        const provenance = JSON.parse(readFileSync(path.join(projectDir, "references", "PROVENANCE.json"), "utf8"))
        expect(provenance[0]).toMatchObject({ name: "identities.md", source: reference })

        const restaged = yield* startMathWorker({
          parentSessionID: parent.id,
          title: "staged-again",
          task: "Prove lemma M using the staged identities.",
          problem: PROBLEM_SEED,
          references: [reference],
          referenceRoots: [sourceDir],
          spawn: () => ({ pid: 987654322 }),
        })
        expect(restaged.projectDir).toBe(projectDir)

        const changedReference = path.join(sourceDir, "identities.md")
        writeFileSync(changedReference, "# A different document entirely")
        const conflict = yield* Effect.exit(
          startMathWorker({
            parentSessionID: parent.id,
            title: "conflict",
            task: "Prove lemma N.",
            problem: PROBLEM_SEED,
            references: [changedReference],
            referenceRoots: [sourceDir],
            spawn: () => ({ pid: 1 }),
          }),
        )
        expect(Exit.isFailure(conflict)).toBe(true)

        const rewritten = yield* Effect.exit(
          startMathWorker({
            parentSessionID: parent.id,
            title: "rewrite",
            task: "Prove lemma O.",
            problem: `${PROBLEM_SEED}\nWith an extra twist.`,
            spawn: () => ({ pid: 1 }),
          }),
        )
        expect(Exit.isFailure(rewritten)).toBe(true)
      } finally {
        rmSync(sourceDir, { recursive: true, force: true })
      }
    }),
  )
})

describe("math.agents", () => {
  it.instance("math-worker cannot nest task or run bash; orchestrator can start workers", () =>
    Effect.gen(function* () {
      const agents = yield* Agent.Service
      const worker = yield* agents.get("math-worker")
      const orch = yield* agents.get("math-orchestrator")
      const verifier = yield* agents.get("math-verifier")
      expect(worker.mode).toBe("subagent")
      expect(orch.mode).toBe("primary")
      expect(orch.hidden).toBe(true)
      expect(verifier.mode).toBe("subagent")
      expect(Permission.evaluate("*", "*", verifier.permission).action).toBe("deny")
      expect(Permission.evaluate("bash", "*", verifier.permission).action).toBe("deny")
      expect(Permission.evaluate("fact_submit", "*", verifier.permission).action).toBe("deny")
      expect(Permission.evaluate("task", "*", worker.permission).action).toBe("deny")
      expect(Permission.evaluate("bash", "*", worker.permission).action).toBe("deny")
      expect(Permission.evaluate("math_worker_start", "*", worker.permission).action).toBe("deny")
      expect(Permission.evaluate("math-truth_fact_submit", "*", worker.permission).action).toBe("allow")
      expect(Permission.evaluate("math-truth_fact_get", "*", worker.permission).action).toBe("allow")
      expect(Permission.evaluate("math_worker_start", "*", orch.permission).action).toBe("allow")
      expect(Permission.evaluate("math_worker_ensure", "*", orch.permission).action).toBe("allow")
      expect(Permission.evaluate("math_worker_task_update", "*", orch.permission).action).toBe("allow")
      expect(Permission.evaluate("math_gm_add", "*", orch.permission).action).toBe("allow")
      expect(Permission.evaluate("math_gm_search", "*", orch.permission).action).toBe("allow")
      expect(Permission.evaluate("math_fact_search", "*", orch.permission).action).toBe("allow")
      expect(Permission.evaluate("math_fact_get", "*", orch.permission).action).toBe("allow")
      expect(Permission.evaluate("math_fact_revoke", "*", orch.permission).action).toBe("allow")
      expect(Permission.evaluate("math_fact_submit", "*", orch.permission).action).toBe("deny")
      expect(Permission.evaluate("math-truth_fact_submit", "*", orch.permission).action).toBe("deny")
      expect(Permission.evaluate("bash", "*", orch.permission).action).toBe("deny")
      expect(Permission.evaluate("task", "*", orch.permission).action).toBe("allow")
      expect(orch.prompt).toContain("same session ID")
      const build = yield* agents.get("build")
      expect(Permission.evaluate("math_worker_start", "*", build.permission).action).toBe("deny")
      expect(Permission.evaluate("math_worker_task_update", "*", build.permission).action).toBe("deny")
      expect(Permission.evaluate("math_gm_add", "*", build.permission).action).toBe("deny")
      expect(Permission.evaluate("math_fact_revoke", "*", worker.permission).action).toBe("deny")
      expect(Permission.evaluate("skill", "verify-proof", build.permission).action).toBe("deny")
      expect(Permission.evaluate("skill", "verify-proof", orch.permission).action).toBe("deny")
      expect(Permission.evaluate("skill", "verify-proof", worker.permission).action).toBe("allow")
    }),
  )
})
