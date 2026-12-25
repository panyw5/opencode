import * as Log from "@opencode-ai/core/util/log"
import { serviceUse } from "@/effect/service-use"
import path from "path"
import { pathToFileURL } from "url"
import os from "os"
import { mergeDeep } from "remeda"
import { Global } from "@opencode-ai/core/global"
import fsNode from "fs/promises"
import { NamedError } from "@opencode-ai/core/util/error"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Auth } from "../auth"
import { Env } from "../env"
import { applyEdits, modify } from "jsonc-parser"
import { InstallationLocal, InstallationVersion } from "@opencode-ai/core/installation/version"
import { existsSync } from "fs"
import { Account } from "@/account/account"
import { isRecord } from "@/util/record"
import type { ConsoleState } from "./console-state"
import { AppFileSystem } from "@opencode-ai/core/filesystem"
import { InstanceState } from "@/effect/instance-state"
import * as ConfigDiagnostics from "@/effect/config-diagnostics"
import { Context, Duration, Effect, Exit, Fiber, Layer, Option, Schema } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/unstable/http"
import { EffectFlock } from "@opencode-ai/core/util/effect-flock"
import { containsPath, type InstanceContext } from "../project/instance-context"
import { NonNegativeInt, PositiveInt, type DeepMutable } from "@opencode-ai/core/schema"
import { ConfigAgent } from "./agent"
import { AgentBackends, AgentChannels } from "@/agent-backend/schema"
import { ConfigAttachment } from "./attachment"
import { ConfigCommand } from "./command"
import { ConfigFormatter } from "./formatter"
import { ConfigLayout } from "./layout"
import { ConfigLSP } from "./lsp"
import { ConfigManaged } from "./managed"
import { ConfigChannels } from "./channels"
import {
  channelsFilePath,
  mainConfigCandidates,
  parseChannelsText,
  serializeChannels,
  stripChannelsKey,
  type ChannelsMap,
} from "./channels-file"
import { ConfigMCP } from "./mcp"
import { ConfigModelID } from "./model-id"
import { ConfigParse } from "./parse"
import { ConfigPaths } from "./paths"
import { ConfigPermission } from "./permission"
import { ConfigPlugin } from "./plugin"
import { ConfigProvider } from "./provider"
import { ConfigReference } from "./reference"
import { ConfigServer } from "./server"
import { ConfigSkills } from "./skills"
import { ConfigVariable } from "./variable"
import { Npm } from "@opencode-ai/core/npm"
import { withTransientReadRetry } from "@/util/effect-http-client"

const log = Log.create({ service: "config" })

// Custom merge function that concatenates array fields instead of replacing them
// Keep remeda's deep conditional merge type out of hot config-loading paths; TS profiling showed it dominates here.
function mergeConfig(target: Info, source: Info): Info {
  return mergeDeep(target, source) as Info
}

function mergeConfigConcatArrays(target: Info, source: Info): Info {
  const merged = mergeConfig(target, source)
  if (target.instructions && source.instructions) {
    merged.instructions = Array.from(new Set([...target.instructions, ...source.instructions]))
  }
  return merged
}

function normalizeLoadedConfig(data: unknown, source: string) {
  if (!isRecord(data)) return data
  const copy = { ...data }
  const hadLegacy = "theme" in copy || "keybinds" in copy || "tui" in copy
  if (!hadLegacy) return copy
  delete copy.theme
  delete copy.keybinds
  delete copy.tui
  log.warn("tui keys in opencode config are deprecated; move them to tui.json", { path: source })
  return copy
}

async function substituteWellKnownRemoteConfig(input: {
  value: unknown
  dir: string
  source: string
  env: Record<string, string>
}) {
  if (!isRecord(input.value) || typeof input.value.url !== "string") return undefined

  const url = await ConfigVariable.substitute({
    text: input.value.url,
    type: "virtual",
    dir: input.dir,
    source: input.source,
    env: input.env,
  })
  const headers = isRecord(input.value.headers)
    ? Object.fromEntries(
        await Promise.all(
          Object.entries(input.value.headers)
            .filter((entry): entry is [string, string] => typeof entry[1] === "string")
            .map(async ([key, value]) => [
              key,
              await ConfigVariable.substitute({
                text: value,
                type: "virtual",
                dir: input.dir,
                source: input.source,
                env: input.env,
              }),
            ]),
        ),
      )
    : undefined

  return { url, headers }
}

const WellKnownConfig = Schema.Struct({
  config: Schema.optional(Schema.Json),
  remote_config: Schema.optional(Schema.Json),
})

async function resolveLoadedPlugins<T extends { plugin?: ConfigPlugin.Spec[] }>(config: T, filepath: string) {
  if (!config.plugin) return config
  for (let i = 0; i < config.plugin.length; i++) {
    // Normalize path-like plugin specs while we still know which config file declared them.
    // This prevents `./plugin.ts` from being reinterpreted relative to some later merge location.
    config.plugin[i] = await ConfigPlugin.resolvePluginSpec(config.plugin[i], filepath)
  }
  return config
}

export type Layout = ConfigLayout.Layout

const LogLevelRef = Schema.Literals(["DEBUG", "INFO", "WARN", "ERROR"]).annotate({
  identifier: "LogLevel",
  description: "Log level",
})

const ConsultContextLevel = Schema.Literals(["none", "files", "skills", "task", "recent"])

const ExternalAgentConfig = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean),
  binaryPath: Schema.optional(Schema.String),
  configHome: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String).annotate({
    description:
      "Default model for this external agent's consult calls (passed to its CLI's model flag when the calling agent does not specify one).",
  }),
  context: Schema.optional(ConsultContextLevel).annotate({
    description:
      "Session context forwarded to the external agent on @-mention consults: none (mention text only), files (+ referenced file contents and workspace facts), skills (+ discovered skill manifest), task (+ mounted project-task brief, the default), recent (+ recent conversation digest).",
  }),
})

const DshAgentConfig = Schema.Struct({
  ...ExternalAgentConfig.fields,
  defaults: Schema.optional(
    Schema.Struct({
      profile: Schema.optional(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]*$/))),
      working_directory: Schema.optional(Schema.String),
      timeout_ms: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 30000, maximum: 1800000 }))),
      patch: Schema.optional(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
      permission_mode: Schema.optional(Schema.String),
      approval_policy: Schema.optional(Schema.Literals(["ask", "never"])),
      additional_writable_roots: Schema.optional(Schema.Array(Schema.String)),
    }),
  ).annotate({
    description: "Installed DSH invocation defaults; explicit consult parameters replace individual fields",
  }),
})

export const Info = Schema.Struct({
  agent_backends: Schema.optional(AgentBackends).annotate({
    description:
      "External advisor transport overrides. Omitted advisors keep their existing CLI JSON or native RPC backend.",
  }),
  agent_channels: Schema.optional(AgentChannels).annotate({
    description: "Session-level external agent channels (ACP): process limits and MCP server exposure.",
  }),
  $schema: Schema.optional(Schema.String).annotate({
    description: "JSON schema reference for configuration validation",
  }),
  shell: Schema.optional(Schema.String).annotate({
    description: "Default shell to use for terminal and bash tool",
  }),
  logLevel: Schema.optional(LogLevelRef).annotate({ description: "Log level" }),
  pi: Schema.optional(
    Schema.Struct({
      enabled: Schema.optional(Schema.Boolean),
      binaryPath: Schema.optional(Schema.String),
      configHome: Schema.optional(Schema.String),
      model: Schema.optional(Schema.String).annotate({
        description:
          "Default model for Pi consult calls (passed to `pi --model` when the calling agent does not specify one).",
      }),
      context: Schema.optional(ConsultContextLevel),
    }),
  ).annotate({
    description:
      "Local Pi external advisor executable and configuration directory. Deprecated: use external_agents.pi instead; this block is folded into external_agents.pi at load time.",
  }),
  external_agents: Schema.optional(
    Schema.Struct({
      codex: Schema.optional(ExternalAgentConfig),
      claude: Schema.optional(ExternalAgentConfig),
      dsh: Schema.optional(DshAgentConfig),
      grok: Schema.optional(ExternalAgentConfig),
      cline: Schema.optional(ExternalAgentConfig),
      droid: Schema.optional(ExternalAgentConfig),
      qoder: Schema.optional(ExternalAgentConfig),
      antigravity: Schema.optional(ExternalAgentConfig),
      devin: Schema.optional(ExternalAgentConfig),
      kiro: Schema.optional(ExternalAgentConfig),
      vibe: Schema.optional(ExternalAgentConfig),
      codebuddy: Schema.optional(ExternalAgentConfig),
      copilot: Schema.optional(ExternalAgentConfig),
      pi: Schema.optional(ExternalAgentConfig),
    }),
  ).annotate({ description: "Local external advisor executables and configuration directories" }),
  server: Schema.optional(ConfigServer.Server).annotate({
    description: "Server configuration for opencode serve and web commands",
  }),
  command: Schema.optional(Schema.Record(Schema.String, ConfigCommand.Info)).annotate({
    description: "Command configuration, see https://opencode.ai/docs/commands",
  }),
  skills: Schema.optional(ConfigSkills.Info).annotate({ description: "Additional skill folder paths" }),
  math: Schema.optional(
    Schema.Struct({
      disabled: Schema.optional(Schema.Boolean).annotate({
        description:
          "Disable Math Mode. Hides its UI entry points and excludes its built-in skills and agents. Defaults to false.",
      }),
    }),
  ).annotate({ description: "Math Mode configuration" }),
  reference: Schema.optional(ConfigReference.Info).annotate({
    description: "Named git or local directory references that can be mentioned as @alias or @alias/path",
  }),
  watcher: Schema.optional(
    Schema.Struct({
      ignore: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
    }),
  ),
  snapshot: Schema.optional(Schema.Boolean).annotate({
    description:
      "Enable or disable snapshot tracking. When false, filesystem snapshots are not recorded and undoing or reverting will not undo/redo file changes. Defaults to true.",
  }),
  // User-facing plugin config is stored as Specs; provenance gets attached later while configs are merged.
  plugin: Schema.optional(Schema.mutable(Schema.Array(ConfigPlugin.Spec))),
  share: Schema.optional(Schema.Literals(["manual", "auto", "disabled"])).annotate({
    description:
      "Control sharing behavior:'manual' allows manual sharing via commands, 'auto' enables automatic sharing, 'disabled' disables all sharing",
  }),
  autoshare: Schema.optional(Schema.Boolean).annotate({
    description: "@deprecated Use 'share' field instead. Share newly created sessions automatically",
  }),
  autoupdate: Schema.optional(Schema.Union([Schema.Boolean, Schema.Literal("notify")])).annotate({
    description:
      "Automatically update to the latest version. Set to true to auto-update, false to disable, or 'notify' to show update notifications",
  }),
  disabled_providers: Schema.optional(Schema.mutable(Schema.Array(Schema.String))).annotate({
    description: "Disable providers that are loaded automatically",
  }),
  enabled_providers: Schema.optional(Schema.mutable(Schema.Array(Schema.String))).annotate({
    description: "When set, ONLY these providers will be enabled. All other providers will be ignored",
  }),
  model: Schema.optional(ConfigModelID).annotate({
    description: "Model to use in the format of provider/model, eg anthropic/claude-2",
  }),
  small_model: Schema.optional(ConfigModelID).annotate({
    description: "Small model to use for tasks like title generation in the format of provider/model",
  }),
  default_agent: Schema.optional(Schema.String).annotate({
    description:
      "Default agent to use when none is specified. Must be a primary agent. Falls back to 'build' if not set or if the specified agent is invalid.",
  }),
  subagent_depth: Schema.optional(NonNegativeInt).annotate({
    description: "Maximum subagent nesting depth. Defaults to 1, which prevents subagents from launching subagents.",
  }),
  username: Schema.optional(Schema.String).annotate({
    description: "Custom username to display in conversations instead of system username",
  }),
  mode: Schema.optional(
    Schema.StructWithRest(
      Schema.Struct({
        build: Schema.optional(ConfigAgent.Info),
        plan: Schema.optional(ConfigAgent.Info),
      }),
      [Schema.Record(Schema.String, ConfigAgent.Info)],
    ),
  ).annotate({ description: "@deprecated Use `agent` field instead." }),
  agent: Schema.optional(
    Schema.StructWithRest(
      Schema.Struct({
        // primary
        plan: Schema.optional(ConfigAgent.Info),
        build: Schema.optional(ConfigAgent.Info),
        // subagent
        general: Schema.optional(ConfigAgent.Info),
        explore: Schema.optional(ConfigAgent.Info),
        scout: Schema.optional(ConfigAgent.Info),
        // specialized
        title: Schema.optional(ConfigAgent.Info),
        summary: Schema.optional(ConfigAgent.Info),
        compaction: Schema.optional(ConfigAgent.Info),
      }),
      [Schema.Record(Schema.String, ConfigAgent.Info)],
    ),
  ).annotate({ description: "Agent configuration, see https://opencode.ai/docs/agents" }),
  provider: Schema.optional(Schema.Record(Schema.String, ConfigProvider.Info)).annotate({
    description: "Custom provider configurations and model overrides",
  }),
  mcp: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.Union([
        ConfigMCP.Info,
        // Matches the legacy `{ enabled: false }` form used to disable a server.
        Schema.Struct({ enabled: Schema.Boolean }),
      ]),
    ),
  ).annotate({ description: "MCP (Model Context Protocol) server configurations" }),
  channels: Schema.optional(Schema.Record(Schema.String, ConfigChannels.Info)).annotate({
    description:
      "IM message channel configurations (feishu, discord, ...). Persisted in {config}/channels.json (not opencode.jsonc) so official OpenCode CLI is not broken by an unknown top-level key. Still exposed on global.config for the API/UI.",
  }),
  formatter: Schema.optional(ConfigFormatter.Info).annotate({
    description:
      "Enable or configure formatters. Omit or set to false to disable, true to enable built-ins, or an object to enable built-ins with overrides.",
  }),
  lsp: Schema.optional(ConfigLSP.Info).annotate({
    description:
      "Enable or configure LSP servers. Omit or set to false to disable, true to enable built-ins, or an object to enable built-ins with overrides.",
  }),
  instructions: Schema.optional(Schema.mutable(Schema.Array(Schema.String))).annotate({
    description: "Additional instruction files or patterns to include",
  }),
  layout: Schema.optional(ConfigLayout.Layout).annotate({ description: "@deprecated Always uses stretch layout." }),
  permission: Schema.optional(ConfigPermission.Info),
  tools: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)),
  browser: Schema.optional(
    Schema.Struct({
      enabled: Schema.optional(Schema.Boolean).annotate({
        description:
          "Enable the embedded browser tools (browser_navigate, browser_read, ...). Default: true. The tools require the opencode desktop app at runtime.",
      }),
    }),
  ).annotate({
    description: "Embedded desktop browser configuration",
  }),
  attachment: Schema.optional(ConfigAttachment.Info).annotate({
    description: "Attachment processing configuration, including image size limits and resizing behavior",
  }),
  enterprise: Schema.optional(
    Schema.Struct({
      url: Schema.optional(Schema.String).annotate({ description: "Enterprise URL" }),
    }),
  ),
  tool_output: Schema.optional(
    Schema.Struct({
      max_lines: Schema.optional(PositiveInt).annotate({
        description: "Maximum lines of tool output before it is truncated and saved to disk (default: 2000)",
      }),
      max_bytes: Schema.optional(PositiveInt).annotate({
        description: "Maximum bytes of tool output before it is truncated and saved to disk (default: 51200)",
      }),
    }),
  ).annotate({
    description:
      "Thresholds for truncating tool output. When output exceeds either limit, the full text is written to the truncation directory and a preview is returned.",
  }),
  compaction: Schema.optional(
    Schema.Struct({
      auto: Schema.optional(Schema.Boolean).annotate({
        description: "Enable automatic compaction when context is full (default: true)",
      }),
      prune: Schema.optional(Schema.Boolean).annotate({
        description: "Enable pruning of old tool outputs (default: true)",
      }),
      tail_turns: Schema.optional(NonNegativeInt).annotate({
        description:
          "Number of recent user turns, including their following assistant/tool responses, to keep verbatim during compaction (default: 2)",
      }),
      preserve_recent_tokens: Schema.optional(NonNegativeInt).annotate({
        description: "Maximum number of tokens from recent turns to preserve verbatim after compaction",
      }),
      reserved: Schema.optional(NonNegativeInt).annotate({
        description: "Token buffer for compaction. Leaves enough window to avoid overflow during compaction.",
      }),
      threshold: Schema.optional(Schema.Number.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(1))).annotate({
        description:
          "Fraction of usable context that triggers automatic compaction (default: 0.9). Set to 1 to wait until the usable window is full.",
      }),
    }),
  ),
  experimental: Schema.optional(
    Schema.Struct({
      disable_paste_summary: Schema.optional(Schema.Boolean),
      batch_tool: Schema.optional(Schema.Boolean).annotate({ description: "Enable the batch tool" }),
      openTelemetry: Schema.optional(Schema.Boolean).annotate({
        description: "Enable OpenTelemetry spans for AI SDK calls (using the 'experimental_telemetry' flag)",
      }),
      primary_tools: Schema.optional(Schema.mutable(Schema.Array(Schema.String))).annotate({
        description: "Tools that should only be available to primary agents.",
      }),
      continue_loop_on_deny: Schema.optional(Schema.Boolean).annotate({
        description: "Continue the agent loop when a tool call is denied",
      }),
      mcp_timeout: Schema.optional(PositiveInt).annotate({
        description: "Timeout in milliseconds for model context protocol (MCP) requests",
      }),
    }),
  ),
}).annotate({ identifier: "Config" })

// Uses the shared `DeepMutable` from `@opencode-ai/core/schema`. See the definition
// there for why the local variant is needed over `Types.DeepMutable` from
// effect-smol (the upstream version collapses `unknown` to `{}`).
export type Info = DeepMutable<Schema.Schema.Type<typeof Info>> & {
  // plugin_origins is derived state, not a persisted config field. It keeps each winning plugin spec together
  // with the file and scope it came from so later runtime code can make location-sensitive decisions.
  plugin_origins?: ConfigPlugin.Origin[]
}

type State = {
  config: Info
  directories: string[]
  deps: Fiber.Fiber<void>[]
  consoleState: ConsoleState
}

export interface Interface {
  readonly get: () => Effect.Effect<Info>
  readonly reload: () => Effect.Effect<Info>
  readonly getGlobal: () => Effect.Effect<Info>
  readonly refreshGlobal: () => Effect.Effect<Info>
  readonly getConsoleState: () => Effect.Effect<ConsoleState>
  readonly update: (config: Info) => Effect.Effect<Info, ProjectConfigDisabled>
  readonly updateGlobal: (config: Info) => Effect.Effect<{ info: Info; changed: boolean }>
  readonly removeGlobalProvider: (providerID: string) => Effect.Effect<{ info: Info; changed: boolean }>
  readonly invalidate: () => Effect.Effect<void>
  readonly directories: () => Effect.Effect<string[]>
  readonly waitForDependencies: () => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Config") {}

export const use = serviceUse(Service)

export class ProjectConfigDisabled extends Schema.TaggedErrorClass<ProjectConfigDisabled>()(
  "ProjectConfigDisabled",
  {},
) {}

function globalConfigFile() {
  const candidates = ["opencode.jsonc", "opencode.json", "config.json"].map((file) =>
    path.join(Global.Path.config, file),
  )
  for (const file of candidates) {
    if (existsSync(file)) return file
  }
  return candidates[0]
}

function patchJsonc(input: string, patch: unknown, path: string[] = [], existing?: unknown): string {
  const providerDelete =
    path.length === 2 && path[0] === "provider" && isRecord(patch) && Object.keys(patch).length === 0
  const providerModels = path.length === 3 && path[0] === "provider" && path[2] === "models"
  const providerHeaders = path.length === 4 && path[0] === "provider" && path[2] === "options" && path[3] === "headers"
  const providerApiKey = path.length === 4 && path[0] === "provider" && path[2] === "options" && path[3] === "apiKey"
  const dshDefaults = path.length === 3 && path[0] === "external_agents" && path[1] === "dsh" && path[2] === "defaults"
  const clearBackendModel = path.length === 3 && path[0] === "agent_backends" && path[2] === "model" && patch === ""
  const replace = existing !== undefined && !isRecord(existing)
  if (!isRecord(patch) || replace || providerDelete || providerModels || providerHeaders || dshDefaults) {
    const value =
      providerDelete ||
      (providerHeaders && isRecord(patch) && Object.keys(patch).length === 0) ||
      (providerApiKey && patch === "") ||
      clearBackendModel
        ? undefined
        : patch
    if (value === undefined) {
      const document = ConfigParse.jsonc(input, "config patch")
      let current: unknown = document
      for (const key of path) {
        if (!isRecord(current) || !(key in current)) return input
        current = current[key]
      }
    }
    const edits = modify(input, path, value, {
      formattingOptions: {
        insertSpaces: true,
        tabSize: 2,
      },
    })
    return applyEdits(input, edits)
  }

  return Object.entries(patch).reduce(
    (result, [key, value]) => patchJsonc(result, value, [...path, key], isRecord(existing) ? existing[key] : undefined),
    input,
  )
}

/** MCP and provider model editors submit complete maps, so omitted entries are deletions rather than merge omissions. */
function mergeWritableConfig(existing: Info, patch: Info): Info {
  const merged = mergeDeep(writable(existing), writable(patch)) as Info
  if ("mcp" in patch) merged.mcp = patch.mcp
  if (patch.external_agents?.dsh && "defaults" in patch.external_agents.dsh) {
    merged.external_agents ??= {}
    merged.external_agents.dsh ??= {}
    merged.external_agents.dsh.defaults = patch.external_agents.dsh.defaults
  }
  for (const backend of Object.values(merged.agent_backends ?? {})) {
    if (backend?.type === "acp" && backend.model === "") delete backend.model
  }
  for (const [providerID, provider] of Object.entries(patch.provider ?? {})) {
    if (Object.keys(provider).length === 0) {
      if (merged.provider) delete merged.provider[providerID]
      continue
    }
    const target = merged.provider?.[providerID]
    if (!target) continue
    if ("models" in provider) target.models = provider.models
    if (provider.options && "headers" in provider.options) {
      if (Object.keys(provider.options.headers ?? {}).length === 0) delete target.options?.headers
      else {
        target.options ??= {}
        target.options.headers = provider.options.headers
      }
    }
    if (provider.options && "apiKey" in provider.options && provider.options.apiKey === "") {
      delete target.options?.apiKey
    }
  }
  return merged
}

function writable(info: Info) {
  const { plugin_origins: _plugin_origins, ...next } = info
  return next
}

function writableGlobal(info: Info) {
  const next = writable(info)
  // When a user changes config from a value back to default in the Desktop app, we don't want to leave a blank `"shell": "",` key
  if ("shell" in next && next.shell === "") return { ...next, shell: undefined }
  // Empty string clears small_model the same way (JSON cannot express undefined deletes over the wire).
  if ("small_model" in next && next.small_model === "") return { ...next, small_model: undefined }
  // IM channels are stored in channels.json — never write them into opencode.jsonc.
  if ("channels" in next) {
    const { channels: _channels, ...rest } = next
    return rest
  }
  return next
}

export const ConfigDirectoryTypoError = NamedError.create("ConfigDirectoryTypoError", {
  path: Schema.String,
  dir: Schema.String,
  suggestion: Schema.String,
})

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* AppFileSystem.Service
    const authSvc = yield* Auth.Service
    const accountSvc = yield* Account.Service
    const env = yield* Env.Service
    const npmSvc = yield* Npm.Service
    const http = yield* HttpClient.HttpClient

    const readConfigFile = (filepath: string) => fs.readFileStringSafe(filepath).pipe(Effect.orDie)

    const fetchRemoteJson = Effect.fnUntraced(function* <S extends Schema.Top>(
      url: string,
      headers: Record<string, string> | undefined,
      schema: S,
    ) {
      const response = yield* HttpClient.filterStatusOk(withTransientReadRetry(http))
        .execute(
          HttpClientRequest.get(url).pipe(HttpClientRequest.acceptJson, HttpClientRequest.setHeaders(headers ?? {})),
        )
        .pipe(
          Effect.catch((error) => Effect.die(new Error(`failed to fetch remote config from ${url}: ${String(error)}`))),
        )
      return yield* HttpClientResponse.schemaBodyJson(schema)(response).pipe(
        Effect.catch((error) => Effect.die(new Error(`failed to decode remote config from ${url}: ${String(error)}`))),
      )
    })

    const loadConfig = Effect.fnUntraced(function* (
      text: string,
      options: { path: string } | { dir: string; source: string },
      env?: Record<string, string>,
    ) {
      const source = "path" in options ? options.path : options.source
      const expanded = yield* Effect.promise(() =>
        ConfigVariable.substitute(
          "path" in options
            ? { text, type: "path", path: options.path, env }
            : { text, type: "virtual", ...options, env },
        ),
      )
      const parsed = ConfigParse.jsonc(expanded, source)
      const data = ConfigParse.schema(Info, normalizeLoadedConfig(parsed, source), source)
      if (!("path" in options)) return data

      yield* Effect.promise(() => resolveLoadedPlugins(data, options.path))
      if (!data.$schema) {
        data.$schema = "https://opencode.ai/config.json"
        const updated = text.replace(/^\s*\{/, '{\n  "$schema": "https://opencode.ai/config.json",')
        yield* fs.writeFileString(options.path, updated).pipe(Effect.catch(() => Effect.void))
      }
      return data
    })

    const loadFile = Effect.fnUntraced(function* (filepath: string, env?: Record<string, string>) {
      log.info("loading", { path: filepath })
      const text = yield* readConfigFile(filepath)
      if (!text) return {} as Info
      return yield* loadConfig(text, { path: filepath }, env)
    })

    const loadChannelsFile = Effect.fnUntraced(function* () {
      const file = channelsFilePath()
      const text = yield* readConfigFile(file)
      if (!text) return {} as ChannelsMap
      try {
        return parseChannelsText(text, file)
      } catch (error) {
        log.error("failed to parse channels.json", { path: file, error: String(error) })
        return {} as ChannelsMap
      }
    })

    const writeChannelsFile = Effect.fnUntraced(function* (channels: ChannelsMap) {
      const file = channelsFilePath()
      const body = serializeChannels(channels)
      yield* fs.writeWithDirs(file, body).pipe(Effect.orDie)
    })

    /** Drop legacy top-level `channels` from opencode.json(c) / config.json so official CLI works. */
    const stripLegacyChannelsFromMainConfigs = Effect.fnUntraced(function* () {
      for (const file of mainConfigCandidates()) {
        const text = yield* readConfigFile(file)
        if (!text) continue
        const next = stripChannelsKey(text)
        if (next === text) continue
        yield* fs.writeFileString(file, next).pipe(Effect.catch(() => Effect.void))
        log.info("migrated channels out of main config", { path: file })
      }
    })

    const deleteProvidersFromSiblingConfigs = Effect.fnUntraced(function* (primary: string, providerIDs: string[]) {
      let changed = false
      for (const file of mainConfigCandidates()) {
        if (file === primary) continue
        const before = yield* readConfigFile(file)
        if (!before) continue
        const existing = ConfigParse.schema(Info, ConfigParse.jsonc(before, file), file)
        const present = providerIDs.filter((providerID) => providerID in (existing.provider ?? {}))
        if (present.length === 0) continue
        const provider = Object.fromEntries(present.map((providerID) => [providerID, {}]))
        const updated = patchJsonc(before, { provider })
        if (updated === before) continue
        yield* fs.writeFileString(file, updated).pipe(Effect.orDie)
        changed = true
        log.info("global config provider deletion removed sibling definitions", {
          file,
          providerIDs: present.join(","),
        })
      }
      return changed
    })

    const loadGlobal = Effect.fnUntraced(function* (env?: Record<string, string>) {
      let result: Info = {}
      // Seed the default global config with the schema for editor completion, but avoid writing when the user
      // explicitly routes config through env-provided paths or content.
      if (!Flag.OPENCODE_CONFIG && !Flag.OPENCODE_CONFIG_DIR && !Flag.OPENCODE_CONFIG_CONTENT) {
        const file = globalConfigFile()
        if (!existsSync(file)) {
          yield* fs
            .writeWithDirs(file, JSON.stringify({ $schema: "https://opencode.ai/config.json" }, null, 2))
            .pipe(Effect.catch(() => Effect.void))
        }
      }
      result = mergeConfig(result, yield* loadFile(path.join(Global.Path.config, "config.json"), env))
      result = mergeConfig(result, yield* loadFile(path.join(Global.Path.config, "opencode.json"), env))
      result = mergeConfig(result, yield* loadFile(path.join(Global.Path.config, "opencode.jsonc"), env))

      const legacy = path.join(Global.Path.config, "config")
      if (existsSync(legacy)) {
        yield* Effect.promise(() =>
          import(pathToFileURL(legacy).href, { with: { type: "toml" } })
            .then(async (mod) => {
              const { provider, model, ...rest } = mod.default
              if (provider && model) result.model = `${provider}/${model}`
              result["$schema"] = "https://opencode.ai/config.json"
              result = mergeConfig(result, rest)
              await fsNode.writeFile(path.join(Global.Path.config, "config.json"), JSON.stringify(result, null, 2))
              await fsNode.unlink(legacy)
            })
            .catch(() => {}),
        )
      }

      // IM channels: prefer dedicated channels.json; migrate legacy top-level key out of main config.
      const legacyChannels = result.channels
      let channels = yield* loadChannelsFile()
      const hasLegacy = legacyChannels && isRecord(legacyChannels) && Object.keys(legacyChannels).length > 0
      const hasFile = Object.keys(channels).length > 0
      if (hasLegacy && !hasFile) {
        channels = legacyChannels as ChannelsMap
        yield* writeChannelsFile(channels).pipe(Effect.catch(() => Effect.void))
      }
      if (hasLegacy) {
        yield* stripLegacyChannelsFromMainConfigs()
      }
      if (Object.keys(channels).length > 0) {
        result = { ...result, channels: channels as Info["channels"] }
      } else {
        const { channels: _drop, ...rest } = result
        result = rest
      }

      return result
    })

    const [cachedGlobal, invalidateGlobal] = yield* Effect.cachedInvalidateWithTTL(
      ConfigDiagnostics.time("globalConfigLoad", loadGlobal()).pipe(
        Effect.tapError((error) =>
          Effect.sync(() => log.error("failed to load global config, using defaults", { error: String(error) })),
        ),
        Effect.orElseSucceed((): Info => ({})),
      ),
      Duration.infinity,
    )

    const getGlobal = Effect.fn("Config.getGlobal")(function* () {
      return yield* cachedGlobal
    })

    const refreshGlobal = Effect.fn("Config.refreshGlobal")(function* () {
      yield* invalidate()
      return yield* cachedGlobal
    })

    const ensureGitignore = Effect.fn("Config.ensureGitignore")(function* (dir: string) {
      const gitignore = path.join(dir, ".gitignore")
      const hasIgnore = yield* fs.existsSafe(gitignore)
      if (!hasIgnore) {
        yield* fs
          .writeFileString(
            gitignore,
            ["node_modules", "package.json", "package-lock.json", "bun.lock", ".gitignore"].join("\n"),
          )
          .pipe(
            Effect.catchIf(
              (e) => e.reason._tag === "PermissionDenied",
              () => Effect.void,
            ),
          )
      }
    })

    const loadInstanceState = Effect.fn("Config.loadInstanceState")(
      function* (ctx: InstanceContext) {
        const auth = yield* authSvc.all().pipe(Effect.orDie)

        let result: Info = {}
        const authEnv: Record<string, string> = {}
        const consoleManagedProviders = new Set<string>()
        let activeOrgName: string | undefined

        const pluginScopeForSource = Effect.fnUntraced(function* (source: string) {
          if (source.startsWith("http://") || source.startsWith("https://")) return "global"
          if (source === "OPENCODE_CONFIG_CONTENT") return "local"
          if (containsPath(source, ctx)) return "local"
          return "global"
        })

        const mergePluginOrigins = Effect.fnUntraced(function* (
          source: string,
          // mergePluginOrigins receives raw Specs from one config source, before provenance for this merge step
          // is attached.
          list: ConfigPlugin.Spec[] | undefined,
          // Scope can be inferred from the source path, but some callers already know whether the config should
          // behave as global or local and can pass that explicitly.
          kind?: ConfigPlugin.Scope,
        ) {
          if (!list?.length) return
          const hit = kind ?? (yield* pluginScopeForSource(source))
          // Merge newly seen plugin origins with previously collected ones, then dedupe by plugin identity while
          // keeping the winning source/scope metadata for downstream installs, writes, and diagnostics.
          const plugins = ConfigPlugin.deduplicatePluginOrigins([
            ...(result.plugin_origins ?? []),
            ...list.map((spec) => ({ spec, source, scope: hit })),
          ])
          result.plugin = plugins.map((item) => item.spec)
          result.plugin_origins = plugins
        })

        const merge = (source: string, next: Info, kind?: ConfigPlugin.Scope) => {
          result = mergeConfigConcatArrays(result, next)
          return mergePluginOrigins(source, next.plugin, kind)
        }

        for (const [key, value] of Object.entries(auth)) {
          if (value.type === "wellknown") {
            const url = key.replace(/\/+$/, "")
            authEnv[value.key] = value.token
            const wellknownURL = `${url}/.well-known/opencode`
            log.debug("fetching remote config", { url: wellknownURL })
            const wellknown = yield* fetchRemoteJson(wellknownURL, undefined, WellKnownConfig)
            const remote = yield* Effect.promise(() =>
              substituteWellKnownRemoteConfig({
                value: wellknown.remote_config,
                dir: url,
                source: wellknownURL,
                env: authEnv,
              }),
            )
            const fetchedConfig = remote
              ? yield* Effect.gen(function* () {
                  log.debug("fetching remote config", { url: remote.url })
                  const data = yield* fetchRemoteJson(remote.url, remote.headers, Schema.Json)
                  if (isRecord(data) && isRecord(data.config)) return data.config
                  if (isRecord(data)) return data
                  return yield* Effect.die(
                    new Error(`failed to decode remote config from ${remote.url}: expected object`),
                  )
                })
              : {}
            const remoteConfig = mergeConfig(isRecord(wellknown.config) ? wellknown.config : {}, fetchedConfig)
            if (!remoteConfig.$schema) remoteConfig.$schema = "https://opencode.ai/config.json"
            const source = wellknownURL
            const next = yield* loadConfig(
              JSON.stringify(remoteConfig),
              {
                dir: path.dirname(source),
                source,
              },
              authEnv,
            )
            yield* merge(source, next, "global")
            log.debug("loaded remote config from well-known", { url })
          }
        }

        const global = yield* ConfigDiagnostics.time(
          "globalConfigAccess",
          Object.keys(authEnv).length ? ConfigDiagnostics.time("globalConfigLoad", loadGlobal(authEnv)) : getGlobal(),
        )
        yield* merge(Global.Path.config, global, "global")

        if (Flag.OPENCODE_CONFIG) {
          yield* merge(Flag.OPENCODE_CONFIG, yield* loadFile(Flag.OPENCODE_CONFIG, authEnv))
          log.debug("loaded custom config", { path: Flag.OPENCODE_CONFIG })
        }

        if (!Flag.OPENCODE_DISABLE_PROJECT_CONFIG) {
          for (const file of yield* ConfigPaths.files("opencode", ctx.directory, ctx.worktree).pipe(Effect.orDie)) {
            yield* merge(file, yield* loadFile(file, authEnv), "local")
          }
        }

        result.agent = result.agent || {}
        result.mode = result.mode || {}
        result.plugin = result.plugin || []

        const directories = yield* ConfigPaths.directories(ctx.directory, ctx.worktree)

        if (Flag.OPENCODE_CONFIG_DIR) {
          log.debug("loading config from OPENCODE_CONFIG_DIR", { path: Flag.OPENCODE_CONFIG_DIR })
        }

        const deps: Fiber.Fiber<void>[] = []

        for (const dir of directories) {
          if (dir.endsWith(".opencode") || dir === Flag.OPENCODE_CONFIG_DIR) {
            for (const file of ["opencode.json", "opencode.jsonc"]) {
              const source = path.join(dir, file)
              log.debug(`loading config from ${source}`)
              yield* merge(source, yield* loadFile(source, authEnv))
              result.agent ??= {}
              result.mode ??= {}
              result.plugin ??= []
            }
          }

          yield* ensureGitignore(dir).pipe(Effect.orDie)

          const dep = yield* npmSvc
            .install(dir, {
              add: [
                {
                  name: "@opencode-ai/plugin",
                  version: InstallationLocal ? undefined : InstallationVersion,
                },
              ],
            })
            .pipe(
              Effect.exit,
              Effect.tap((exit) =>
                Exit.isFailure(exit)
                  ? Effect.sync(() => {
                      log.warn("background dependency install failed", { dir, error: String(exit.cause) })
                    })
                  : Effect.void,
              ),
              Effect.asVoid,
              Effect.forkDetach,
            )
          deps.push(dep)

          result.command = mergeDeep(result.command ?? {}, yield* Effect.promise(() => ConfigCommand.load(dir)))
          result.agent = mergeDeep(result.agent ?? {}, yield* Effect.promise(() => ConfigAgent.load(dir)))
          result.agent = mergeDeep(result.agent ?? {}, yield* Effect.promise(() => ConfigAgent.loadMode(dir)))
          // Auto-discovered plugins under `.opencode/plugin(s)` are already local files, so ConfigPlugin.load
          // returns normalized Specs and we only need to attach origin metadata here.
          const list = yield* Effect.promise(() => ConfigPlugin.load(dir))
          yield* mergePluginOrigins(dir, list)
        }

        if (process.env.OPENCODE_CONFIG_CONTENT) {
          const source = "OPENCODE_CONFIG_CONTENT"
          const next = yield* loadConfig(process.env.OPENCODE_CONFIG_CONTENT, {
            dir: ctx.directory,
            source,
          })
          yield* merge(source, next, "local")
          log.debug("loaded custom config from OPENCODE_CONFIG_CONTENT")
        }

        const activeAccount = Option.getOrUndefined(
          yield* accountSvc.active().pipe(Effect.catch(() => Effect.succeed(Option.none()))),
        )
        if (activeAccount?.active_org_id) {
          const accountID = activeAccount.id
          const orgID = activeAccount.active_org_id
          const url = activeAccount.url
          yield* Effect.gen(function* () {
            const [configOpt, tokenOpt] = yield* Effect.all(
              [accountSvc.config(accountID, orgID), accountSvc.token(accountID)],
              { concurrency: 2 },
            )
            if (Option.isSome(tokenOpt)) {
              process.env["OPENCODE_CONSOLE_TOKEN"] = tokenOpt.value
              yield* env.set("OPENCODE_CONSOLE_TOKEN", tokenOpt.value)
            }

            if (Option.isSome(configOpt)) {
              const source = `${url}/api/config`
              const next = yield* loadConfig(JSON.stringify(configOpt.value), {
                dir: path.dirname(source),
                source,
              })
              for (const providerID of Object.keys(next.provider ?? {})) {
                consoleManagedProviders.add(providerID)
              }
              yield* merge(source, next, "global")
            }
          }).pipe(
            Effect.withSpan("Config.loadActiveOrgConfig"),
            Effect.catch((err) => {
              log.debug("failed to fetch remote account config", {
                error: err instanceof Error ? err.message : String(err),
              })
              return Effect.void
            }),
          )
        }

        const managedDir = ConfigManaged.managedConfigDir()
        if (existsSync(managedDir)) {
          for (const file of ["opencode.json", "opencode.jsonc"]) {
            const source = path.join(managedDir, file)
            yield* merge(source, yield* loadFile(source), "global")
          }
        }

        // macOS managed preferences (.mobileconfig deployed via MDM) override everything
        const managed = yield* Effect.promise(() => ConfigManaged.readManagedPreferences())
        if (managed) {
          result = mergeConfigConcatArrays(
            result,
            yield* loadConfig(managed.text, {
              dir: path.dirname(managed.source),
              source: managed.source,
            }),
          )
        }

        for (const [name, mode] of Object.entries(result.mode ?? {})) {
          result.agent = mergeDeep(result.agent ?? {}, {
            [name]: {
              ...mode,
              mode: "primary" as const,
            },
          })
        }

        if (Flag.OPENCODE_PERMISSION) {
          try {
            result.permission = mergeDeep(result.permission ?? {}, JSON.parse(Flag.OPENCODE_PERMISSION))
          } catch (err) {
            log.warn("OPENCODE_PERMISSION contains invalid JSON, skipping", { err })
          }
        }

        if (result.tools) {
          const perms: Record<string, ConfigPermission.Action> = {}
          for (const [tool, enabled] of Object.entries(result.tools)) {
            const action: ConfigPermission.Action = enabled ? "allow" : "deny"
            if (tool === "write" || tool === "edit" || tool === "patch") {
              perms.edit = action
              continue
            }
            perms[tool] = action
          }
          result.permission = mergeDeep(perms, result.permission ?? {})
        }

        // Legacy top-level `pi` folds into `external_agents.pi`; the unified key wins per field.
        if (result.pi) {
          result.external_agents = {
            ...result.external_agents,
            pi: { ...result.pi, ...result.external_agents?.pi },
          }
          delete result.pi
        }

        if (!result.username) result.username = os.userInfo().username

        if (result.autoshare === true && !result.share) {
          result.share = "auto"
        }

        if (Flag.OPENCODE_DISABLE_AUTOCOMPACT) {
          result.compaction = { ...result.compaction, auto: false }
        }
        if (Flag.OPENCODE_DISABLE_PRUNE) {
          result.compaction = { ...result.compaction, prune: false }
        }

        return {
          config: result,
          directories,
          deps,
          consoleState: {
            consoleManagedProviders: Array.from(consoleManagedProviders),
            activeOrgName,
            switchableOrgCount: 0,
          },
        }
      },
      Effect.provideService(AppFileSystem.Service, fs),
    )

    const state = yield* InstanceState.make<State>(
      Effect.fn("Config.state")(function* (ctx) {
        return yield* ConfigDiagnostics.time("configLoad", loadInstanceState(ctx)).pipe(Effect.orDie)
      }),
    )

    const get = Effect.fn("Config.get")(function* () {
      return (yield* InstanceState.getWithConfigTiming(state)).config
    })

    const reload = Effect.fn("Config.reload")(function* () {
      const directory = yield* InstanceState.directory
      log.info("project config reload started", { scope: "directory", directory })
      yield* InstanceState.invalidate(state)
      const info = yield* get()
      log.info("project config reload completed", { scope: "directory", directory })
      return info
    })

    const directories = Effect.fn("Config.directories")(function* () {
      return yield* InstanceState.use(state, (s) => s.directories)
    })

    const getConsoleState = Effect.fn("Config.getConsoleState")(function* () {
      return yield* InstanceState.use(state, (s) => s.consoleState)
    })

    const waitForDependencies = Effect.fn("Config.waitForDependencies")(function* () {
      yield* InstanceState.useEffect(state, (s) =>
        Effect.forEach(s.deps, Fiber.join, { concurrency: "unbounded" }).pipe(Effect.asVoid),
      )
    })

    const update = Effect.fn("Config.update")(function* (config: Info) {
      const directory = yield* InstanceState.directory
      if (Flag.OPENCODE_DISABLE_PROJECT_CONFIG) return yield* new ProjectConfigDisabled()

      // Match discovery precedence within this directory. Never write to an ancestor or
      // merge the old, undiscovered project config.json into an active config.
      const [json, jsonc] = ConfigPaths.fileInDirectory(directory, "opencode")
      const jsoncText = yield* readConfigFile(jsonc)
      const file = jsoncText === undefined ? json : jsonc
      const text = jsoncText ?? (yield* readConfigFile(json))
      const before = text?.trim() ? text : "{}"
      const existing = ConfigParse.jsonc(before, file)
      if (!isRecord(existing)) {
        return yield* Effect.die(new Error("Expected a project config object"))
      }

      // Edit the raw document, not the resolved config, to preserve comments, variable
      // references, and relative plugin specs. MCP edits replace the file-local map.
      const { mcp, ...rest } = writable(config)
      log.info("project config save started", { scope: "directory", directory, file })
      let after = patchJsonc(before, rest, [], existing)
      if ("mcp" in config) {
        after = applyEdits(
          after,
          modify(after, ["mcp"], mcp, { formattingOptions: { insertSpaces: true, tabSize: 2 } }),
        )
      }
      const changed = before !== after
      if (changed) yield* fs.writeFileString(file, after).pipe(Effect.orDie)
      log.info("project config save completed", { scope: "directory", directory, file, changed })
      return yield* reload()
    })

    const invalidate = Effect.fn("Config.invalidate")(function* () {
      yield* invalidateGlobal
      yield* InstanceState.invalidateAll(state)
    })

    const updateGlobal = Effect.fn("Config.updateGlobal")(function* (config: Info) {
      const file = globalConfigFile()
      const before = (yield* readConfigFile(file)) ?? "{}"
      // Capture channels before writableGlobal strips them (they go to channels.json).
      const channelsPatch = config.channels
      const channelsTouched = "channels" in config
      const patch = writableGlobal(config)
      const existingForLog = ConfigParse.schema(Info, ConfigParse.jsonc(before, file), file)
      const providerDeletes: string[] = []
      for (const [providerID, provider] of Object.entries(patch.provider ?? {})) {
        if (Object.keys(provider).length === 0) {
          providerDeletes.push(providerID)
          log.info("global config provider deletion applying", {
            providerID,
            file,
            existed: providerID in (existingForLog.provider ?? {}),
          })
          continue
        }
        if (!("models" in provider)) continue
        const previousModels = Object.keys(existingForLog.provider?.[providerID]?.models ?? {})
        const nextModels = Object.keys(provider.models ?? {})
        const removedModels = previousModels.filter((modelID) => !nextModels.includes(modelID))
        if (removedModels.length === 0) continue
        log.info("global config provider model deletion requested", {
          providerID,
          previousModelCount: previousModels.length,
          nextModelCount: nextModels.length,
          removedModels: removedModels.join(","),
        })
      }

      let next: Info
      let changed: boolean
      if (!file.endsWith(".jsonc")) {
        const existing = ConfigParse.schema(Info, ConfigParse.jsonc(before, file), file)
        const { channels: _legacy, ...existingMain } = existing
        const merged = mergeWritableConfig(existingMain, patch)
        // Never persist channels on the main config file.
        const { channels: _drop, ...mainOnly } = merged as Info
        const serialized = JSON.stringify(mainOnly, null, 2)
        changed = serialized !== before
        if (changed) yield* fs.writeFileString(file, serialized).pipe(Effect.orDie)
        next = mainOnly
      } else {
        const { mcp: mcpPatch, ...restPatch } = patch
        let updated = patchJsonc(before, restPatch)
        if ("mcp" in patch) {
          const edits = modify(updated, ["mcp"], mcpPatch, {
            formattingOptions: {
              insertSpaces: true,
              tabSize: 2,
            },
          })
          updated = applyEdits(updated, edits)
        }
        // Ensure any legacy top-level channels key is removed from the main file.
        updated = stripChannelsKey(updated)
        next = ConfigParse.schema(Info, ConfigParse.jsonc(updated, file), file)
        const { channels: _drop, ...mainOnly } = next
        next = mainOnly
        changed = updated !== before
        if (changed) yield* fs.writeFileString(file, updated).pipe(Effect.orDie)
      }

      const siblingProvidersChanged =
        providerDeletes.length > 0 ? yield* deleteProvidersFromSiblingConfigs(file, providerDeletes) : false

      // Also scrub sibling main config files if they still carry legacy channels.
      yield* stripLegacyChannelsFromMainConfigs()

      // Full-replace channels map in channels.json when the client sends `channels`.
      // UI always posts the complete map (add/edit/delete), so replace not deep-merge.
      let channelsChanged = false
      if (channelsTouched) {
        const channels = (channelsPatch ?? {}) as ChannelsMap
        const prevText = (yield* readConfigFile(channelsFilePath())) ?? ""
        let prev: ChannelsMap = {}
        try {
          if (prevText.trim()) prev = parseChannelsText(prevText, channelsFilePath())
        } catch {
          prev = {}
        }
        channelsChanged = JSON.stringify(prev) !== JSON.stringify(channels)
        if (channelsChanged) yield* writeChannelsFile(channels)
        next = { ...next, channels: channels as Info["channels"] }
      } else {
        // Preserve existing channels in the returned info (main file no longer holds them).
        const existingChannels = yield* loadChannelsFile()
        if (Object.keys(existingChannels).length > 0) {
          next = { ...next, channels: existingChannels as Info["channels"] }
        }
      }

      changed = changed || siblingProvidersChanged || channelsChanged

      yield* invalidate()
      next = yield* getGlobal()

      // Restart IM channel runtimes when channel config changes (best-effort).
      if (channelsChanged && next.channels !== undefined) {
        yield* Effect.promise(async () => {
          try {
            const { startChannels } = await import("@/channel")
            const { url: serverUrl } = await import("@/server/server")
            // Server may not be listening yet; listen() will start channels.
            if (!serverUrl) return
            await startChannels({
              baseUrl: serverUrl.origin,
              channels: next.channels as never,
            })
          } catch {
            // ignore restart failures during config write
          }
        }).pipe(Effect.catch(() => Effect.void))
      }

      return { info: next, changed }
    })

    const removeGlobalProvider = Effect.fn("Config.removeGlobalProvider")(function* (providerID: string) {
      const file = globalConfigFile()
      const before = (yield* readConfigFile(file)) ?? "{}"
      log.info("removing global provider config", { providerID, file })

      let updated: string
      if (file.endsWith(".jsonc")) {
        const edits = modify(before, ["provider", providerID], undefined, {
          formattingOptions: {
            insertSpaces: true,
            tabSize: 2,
          },
        })
        updated = applyEdits(before, edits)
      } else {
        const existing = ConfigParse.schema(Info, ConfigParse.jsonc(before, file), file)
        const providers = { ...(existing.provider ?? {}) }
        delete providers[providerID]
        const next = { ...existing, provider: providers }
        updated = JSON.stringify(next, null, 2)
      }

      const changed = updated !== before
      log.info("global provider config removal prepared", { providerID, changed })
      if (changed) {
        yield* fs.writeFileString(file, updated).pipe(Effect.orDie)
        log.info("global provider config removal persisted", { providerID, file })
      }
      yield* invalidate()
      const info = yield* cachedGlobal
      log.info("global provider config removal reloaded", {
        providerID,
        present: providerID in (info.provider ?? {}),
      })
      return { info, changed }
    })

    return Service.of({
      get,
      reload,
      getGlobal,
      refreshGlobal,
      getConsoleState,
      update,
      updateGlobal,
      removeGlobalProvider,
      invalidate,
      directories,
      waitForDependencies,
    })
  }),
)

export const defaultLayer = layer.pipe(
  Layer.provide(EffectFlock.defaultLayer),
  Layer.provide(AppFileSystem.defaultLayer),
  Layer.provide(Env.defaultLayer),
  Layer.provide(Auth.defaultLayer),
  Layer.provide(Account.defaultLayer),
  Layer.provide(Npm.defaultLayer),
  Layer.provide(FetchHttpClient.layer),
)

export * as Config from "./config"
