import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { Global } from "@opencode-ai/core/global"
import type { Config, Hooks, Plugin } from "@opencode-ai/plugin"
import * as Log from "@opencode-ai/core/util/log"
import { Effect } from "effect"
import {
  COMMANDCODE_API_BASE,
  COMMANDCODE_MAX_OUTPUT_TOKENS,
  COMMANDCODE_PACKAGE,
  COMMANDCODE_PROVIDER_ID,
  type CommandCodeModelEntry,
} from "../provider/commandcode"

const log = Log.create({ service: "plugin.commandcode" })

const FALLBACK_MODELS: Array<[string, string, number]> = [
  ["claude-sonnet-5-6", "Claude Sonnet 5.6", 1_000_000],
  ["claude-sonnet-5-5", "Claude Sonnet 5.5", 1_000_000],
  ["claude-sonnet-5", "Claude Sonnet 5", 1_000_000],
  ["claude-sonnet-4-6", "Claude Sonnet 4.6", 1_000_000],
  ["claude-fable-5-2", "Claude Fable 5.2", 1_000_000],
  ["claude-fable-5-1", "Claude Fable 5.1", 1_000_000],
  ["claude-fable-5", "Claude Fable 5", 1_000_000],
  ["claude-opus-5-6", "Claude Opus 5.6", 1_000_000],
  ["claude-opus-5-5", "Claude Opus 5.5", 1_000_000],
  ["claude-opus-5", "Claude Opus 5", 1_000_000],
  ["claude-opus-4-8", "Claude Opus 4.8", 1_000_000],
  ["claude-opus-4-7", "Claude Opus 4.7", 1_000_000],
  ["claude-haiku-5-5", "Claude Haiku 5.5", 1_000_000],
  ["claude-haiku-4-5-20251001", "Claude Haiku 4.5", 200_000],
  ["gpt-6.3-astra", "GPT-6.3 Astra", 1_050_000],
  ["gpt-6.2-astra", "GPT-6.2 Astra", 1_050_000],
  ["gpt-6.2-sol", "GPT-6.2 Sol", 1_050_000],
  ["gpt-6.1-sol", "GPT-6.1 Sol", 1_050_000],
  ["gpt-6.1-terra", "GPT-6.1 Terra", 1_050_000],
  ["gpt-6-astra", "GPT-6 Astra", 1_050_000],
  ["gpt-6-sol", "GPT-6 Sol", 1_050_000],
  ["gpt-6-luna", "GPT-6 Luna", 1_050_000],
  ["gpt-5.6-sol", "GPT-5.6 Sol", 1_050_000],
  ["gpt-5.6-terra", "GPT-5.6 Terra", 1_050_000],
  ["gpt-5.6-luna", "GPT-5.6 Luna", 1_050_000],
  ["gpt-5.5", "GPT-5.5", 400_000],
  ["gpt-5.4", "GPT-5.4", 400_000],
  ["gpt-5.3-codex", "GPT-5.3 Codex", 400_000],
  ["gpt-5.4-mini", "GPT-5.4 Mini", 400_000],
  ["deepseek/deepseek-v4-pro", "DeepSeek V4 Pro (latest)", 1_000_000],
  ["deepseek/deepseek-v4-flash", "DeepSeek V4 Flash (latest)", 1_000_000],
  ["deepseek/deepseek-v4-flash-vision-exp", "DeepSeek V4 Flash Vision (exp)", 1_000_000],
  ["deepseek/deepseek-v4-flash-fast", "DeepSeek V4 Flash Fast", 1_000_000],
  ["deepseek/deepseek-v4.1-flash", "DeepSeek V4.1 Flash", 1_000_000],
  ["deepseek/deepseek-v4.1-flash-fast", "DeepSeek V4.1 Flash Fast (latest)", 1_000_000],
  ["deepseek/deepseek-v4.1-flash-ultrafast", "DeepSeek V4.1 Flash Ultrafast", 1_048_576],
  ["moonshotai/Kimi-K3.1-Pro", "Kimi K3.1 Pro", 1_048_576],
  ["moonshotai/Kimi-K3", "Kimi K3", 1_000_000],
  ["moonshotai/Kimi-K2.7-Code", "Kimi K2.7 Code", 256_000],
  ["moonshotai/Kimi-K2.7-Code-Highspeed", "Kimi K2.7 Code HighSpeed", 262_000],
  ["moonshotai/Kimi-K2.6", "Kimi K2.6", 256_000],
  ["moonshotai/Kimi-K2.5", "Kimi K2.5", 256_000],
  ["zai-org/GLM-5.4", "GLM-5.4", 1_000_000],
  ["z-ai/glm-5.3-flash", "GLM-5.3 Flash", 1_048_576],
  ["z-ai/glm-5.3-flashx", "GLM-5.3 FlashX", 1_000_000],
  ["zai-org/GLM-5.3", "GLM-5.3", 1_000_000],
  ["zai-org/GLM-5.2", "GLM-5.2", 1_000_000],
  ["zai-org/GLM-5.2-Fast", "GLM-5.2 Fast", 1_000_000],
  ["zai-org/GLM-5.1", "GLM-5.1", 200_000],
  ["zai-org/GLM-5", "GLM-5", 200_000],
  ["minimax/minimax-m4", "MiniMax M4", 1_000_000],
  ["minimax/minimax-m3.1-flash", "MiniMax M3.1 Flash", 1_000_000],
  ["MiniMaxAI/MiniMax-M3", "MiniMax M3", 1_000_000],
  ["MiniMaxAI/MiniMax-M2.7", "MiniMax M2.7", 200_000],
  ["MiniMaxAI/MiniMax-M2.5", "MiniMax M2.5", 200_000],
  ["ornith/ornith-1.5-122b", "Ornith 1.5 122B", 262_144],
  ["xiaomi/mimo-v2.6-pro", "MiMo V2.6 Pro", 1_048_576],
  ["xiaomi/mimo-v2.6-pro-ultraspeed", "MiMo V2.6 Pro UltraSpeed", 1_048_576],
  ["xiaomi/mimo-v2.6-flash", "MiMo V2.6 Flash", 1_048_576],
  ["xiaomi/mimo-v2.5-pro", "MiMo V2.5 Pro", 1_000_000],
  ["xiaomi/mimo-v2.5", "MiMo V2.5", 1_000_000],
  ["Qwen/Qwen4-Max", "Qwen 4 Max", 1_000_000],
  ["Qwen/Qwen3.8-Max-Prime", "Qwen 3.8 Max Prime", 1_000_000],
  ["Qwen/Qwen3.8-Omni-Flash", "Qwen 3.8 Omni Flash", 1_000_000],
  ["Qwen/Qwen3.8-Max-0902", "Qwen 3.8 Max 0902", 1_000_000],
  ["Qwen/Qwen3.8-Max", "Qwen 3.8 Max", 1_000_000],
  ["Qwen/Qwen3.8-27B", "Qwen 3.8 27B", 262_144],
  ["Qwen/Qwen3.8-Flash", "Qwen 3.8 Flash", 1_000_000],
  ["Qwen/Qwen3.7-Max", "Qwen 3.7 Max", 1_000_000],
  ["Qwen/Qwen3.7-Plus", "Qwen 3.7 Plus", 1_000_000],
  ["Qwen/Qwen3.7-Flash", "Qwen 3.7 Flash", 1_000_000],
  ["Qwen/Qwen3.6-Max-Preview", "Qwen 3.6 Max Preview", 200_000],
  ["Qwen/Qwen3.6-Plus", "Qwen 3.6 Plus", 200_000],
  ["meituan/LongCat-2.0", "LongCat 2.0", 1_048_576],
  ["stepfun/Step-5", "Step 5", 1_000_000],
  ["stepfun/Step-5-Preview", "Step 5 Preview", 1_000_000],
  ["stepfun/Step-3.7-Flash", "Step 3.7 Flash", 256_000],
  ["stepfun/Step-3.5-Flash", "Step 3.5 Flash", 262_144],
  ["tencent/hy4", "Tencent Hy4", 1_024_000],
  ["tencent/hy4.1-flash", "Tencent Hy4.1 Flash", 1_024_000],
  ["tencent/hy4-flash", "Tencent Hy4 Flash", 1_024_000],
  ["tencent/hy4-preview", "Tencent Hy4 Preview", 1_048_576],
  ["tencent/hy3-paid", "Tencent Hy3", 262_144],
  ["google/gemini-helium", "Gemini Helium", 1_000_000],
  ["google/gemini-4-neon", "Gemini 4 Neon", 1_000_000],
  ["google/gemini-4-carbon", "Gemini 4 Carbon", 1_000_000],
  ["google/gemini-4-argon", "Gemini 4 Argon", 1_000_000],
  ["google/gemini-3.8-flash", "Gemini 3.8 Flash", 1_000_000],
  ["google/gemini-3.7-flash", "Gemini 3.7 Flash", 1_048_576],
  ["google/gemini-3.6-flash", "Gemini 3.6 Flash", 1_000_000],
  ["google/gemini-3.5-flash", "Gemini 3.5 Flash", 1_000_000],
  ["google/gemini-3.5-flash-lite", "Gemini 3.5 Flash Lite", 1_000_000],
  ["google/gemini-3.1-flash-lite", "Gemini 3.1 Flash Lite", 1_000_000],
  ["sakana/fugu-ultra", "Fugu Ultra", 1_000_000],
  ["nvidia/nemotron-3.5-super-vl", "Nemotron 3.5 Super VL", 262_144],
  ["nvidia/nemotron-3-ultra-550b-a55b", "Nemotron 3 Ultra", 1_000_000],
  ["thinkingmachines/inkling-2-mini", "Inkling 2 Mini", 1_048_576],
  ["thinkingmachines/inkling-2-small", "Inkling 2 Small", 1_000_000],
  ["thinkingmachines/inkling", "Inkling", 256_000],
  ["thinkingmachines/inkling-small", "Inkling Small", 1_000_000],
  ["recursive/flint-v1.1:free", "Flint 1.1", 262_144],
  ["reflection/beam-contributor:free", "Beam 1.0 Contributor", 1_048_576],
  ["stealth/glyph-cluster:free", "Glyph Cluster", 256_000],
  ["stealth/crux-alpha:free", "Crux Alpha", 1_048_576],
  ["stealth/space-bunny-alpha", "Space Bunny Alpha", 1_000_000],
  ["stealth/pixel-canary", "Pixel Canary", 262_144],
  ["poolside/laguna-s-2.1-free", "Laguna S 2.1", 256_000],
  ["inclusionai/ling-3.1-flash", "Ling 3.1 Flash", 262_144],
  ["inclusionai/ling-3.1-flash-1019", "Ling 3.1 Flash 1019", 1_000_000],
  ["inclusionai/ling-3.0-flash-sante:free", "Ling 3.0 Flash Sante", 262_144],
  ["meta/muse-spark-open", "Muse Spark Open", 1_048_576],
  ["meta/muse-wonder-1.0", "Muse Wonder", 1_048_576],
  ["meta/muse-ember", "Muse Ember", 1_048_576],
  ["meta/muse-ember-1.1", "Muse Ember 1.1", 1_048_576],
  ["meta/muse-spark-1.1", "Muse Spark 1.1", 1_048_576],
  ["meta/muse-spark-1.2", "Muse Spark 1.2", 1_048_576],
  ["meta/muse-spark-1.2-contributor", "Muse Spark 1.2 Contributor", 1_048_576],
  ["meta/muse-spark-1.3", "Muse Spark 1.3", 1_048_576],
  ["meta/muse-spark-1.3-contributor", "Muse Spark 1.3 Contributor", 1_048_576],
  ["mistral/mistral-large-4", "Mistral Large 4", 524_288],
  ["mistral/mistral-5-flash", "Mistral 5 Flash", 1_048_576],
  ["mistral/mistral-5-nano", "Mistral 5 Nano", 1_048_576],
  ["amazon/ergo-1.0", "Ergo 1.0", 1_048_576],
  ["subquadratic/subq-savant-1.5", "SubQ Savant 1.5", 4_194_304],
  ["subquadratic/subq-savant-1.4", "SubQ Savant 1.4", 4_194_304],
  ["xai/grok-4.5", "Grok 4.5", 500_000],
  ["xai/grok-4.6", "Grok 4.6", 500_000],
  ["xai/grok-4.7", "Grok 4.7", 500_000],
]

const REASONING_MODELS = new Set([
  "claude-sonnet-5-6",
  "claude-sonnet-5-5",
  "claude-sonnet-5",
  "claude-sonnet-4-6",
  "claude-fable-5-2",
  "claude-fable-5-1",
  "claude-fable-5",
  "claude-opus-5-6",
  "claude-opus-5-5",
  "claude-opus-5",
  "claude-opus-4-8",
  "claude-opus-4-7",
  "claude-haiku-5-5",
  "gpt-6.3-astra",
  "gpt-6.2-astra",
  "gpt-6.2-sol",
  "gpt-6.1-sol",
  "gpt-6.1-terra",
  "gpt-6-astra",
  "gpt-6-sol",
  "gpt-6-luna",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
  "gpt-5.5",
  "gpt-5.4",
  "gpt-5.3-codex",
  "gpt-5.4-mini",
  "deepseek/deepseek-v4-pro",
  "deepseek/deepseek-v4-flash",
  "deepseek/deepseek-v4-flash-vision-exp",
  "deepseek/deepseek-v4-flash-fast",
  "deepseek/deepseek-v4.1-flash",
  "deepseek/deepseek-v4.1-flash-fast",
  "deepseek/deepseek-v4.1-flash-ultrafast",
  "Qwen/Qwen4-Max",
  "Qwen/Qwen3.8-Max-Prime",
  "Qwen/Qwen3.8-Max",
  "Qwen/Qwen3.8-Max-0902",
  "Qwen/Qwen3.7-Max",
  "google/gemini-helium",
  "google/gemini-4-neon",
  "google/gemini-4-carbon",
  "google/gemini-4-argon",
  "google/gemini-3.8-flash",
  "google/gemini-3.7-flash",
  "google/gemini-3.6-flash",
  "google/gemini-3.5-flash",
  "google/gemini-3.5-flash-lite",
  "google/gemini-3.1-flash-lite",
  "xai/grok-4.5",
  "xai/grok-4.6",
  "xai/grok-4.7",
])

function fallbackCatalog(): CommandCodeModelEntry[] {
  return FALLBACK_MODELS.map(([id, name, contextLength]) => ({ id, name, contextLength }))
}

export function commandCodeFallbackModelsDevProvider() {
  return {
    id: COMMANDCODE_PROVIDER_ID,
    name: "Command Code",
    env: ["COMMANDCODE_API_KEY"],
    npm: COMMANDCODE_PACKAGE,
    api: COMMANDCODE_API_BASE,
    models: Object.fromEntries(
      FALLBACK_MODELS.map(([id, name, contextLength]) => [
        id,
        {
          id,
          name,
          release_date: "",
          attachment: false,
          reasoning: REASONING_MODELS.has(id),
          temperature: true,
          tool_call: true,
          limit: {
            context: contextLength,
            output: Math.min(contextLength, COMMANDCODE_MAX_OUTPUT_TOKENS),
          },
          modalities: { input: ["text"] as const, output: ["text"] as const },
        },
      ]),
    ),
  }
}

const CATALOG_CACHE_VERSION = 1

const catalogCacheFilePath = () =>
  process.env.OPENCODE_COMMANDCODE_CATALOG ?? join(Global.Path.cache, "commandcode-models.json")

let catalogCache: CommandCodeModelEntry[] | undefined
let catalogRefreshed = false
let catalogRefresh: Promise<void> | undefined

function catalogEntry(item: unknown): CommandCodeModelEntry[] {
  if (!item || typeof item !== "object") return []
  const data = item as Record<string, unknown>
  if (typeof data.id !== "string" || typeof data.name !== "string") return []
  const contextLength =
    typeof data.contextLength === "number"
      ? data.contextLength
      : typeof data.context_length === "number"
        ? data.context_length
        : undefined
  if (contextLength === undefined) return []
  return [{ id: data.id, name: data.name, contextLength }]
}

function readCachedCatalog(): CommandCodeModelEntry[] | undefined {
  if (catalogCache) return catalogCache
  try {
    const parsed = JSON.parse(readFileSync(catalogCacheFilePath(), "utf8")) as {
      version?: unknown
      models?: unknown
    }
    if (parsed?.version !== CATALOG_CACHE_VERSION || !Array.isArray(parsed.models)) return undefined
    const models = parsed.models.flatMap(catalogEntry)
    if (models.length === 0) return undefined
    catalogCache = models
    return models
  } catch {
    return undefined
  }
}

function persistCatalog(models: CommandCodeModelEntry[]) {
  try {
    const file = catalogCacheFilePath()
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify({ version: CATALOG_CACHE_VERSION, fetchedAt: Date.now(), models }))
  } catch (error) {
    log.warn("failed to persist Command Code model catalog", {
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

async function fetchCatalog(): Promise<CommandCodeModelEntry[]> {
  const response = await fetch(`${COMMANDCODE_API_BASE}/provider/v1/models`, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(10_000),
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const value: unknown = await response.json()
  if (!value || typeof value !== "object" || !Array.isArray((value as { data?: unknown }).data)) {
    throw new Error("unexpected model catalog shape")
  }
  const models = (value as { data: unknown[] }).data.flatMap(catalogEntry)
  if (models.length === 0) throw new Error("empty model catalog")
  log.info("loaded Command Code model catalog", { count: models.length })
  return models
}

export function refreshCommandCodeCatalog(): Promise<void> {
  if (!catalogRefreshed) {
    catalogRefreshed = true
    catalogRefresh = fetchCatalog()
      .then((models) => {
        catalogCache = models
        persistCatalog(models)
      })
      .catch((error) => {
        catalogRefreshed = false
        log.warn("Command Code model catalog refresh failed", {
          error: error instanceof Error ? error.message : String(error),
        })
      })
      .finally(() => {
        catalogRefresh = undefined
      })
  }
  return catalogRefresh ?? Promise.resolve()
}

export function readCommandCodeAuthFile(): string | undefined {
  try {
    const parsed = JSON.parse(readFileSync(join(homedir(), ".commandcode", "auth.json"), "utf8")) as Record<
      string,
      unknown
    >
    return typeof parsed.apiKey === "string" && parsed.apiKey.trim() ? parsed.apiKey : undefined
  } catch {
    return undefined
  }
}

export function resolveCommandCodeRuntimeAuth(input: { stored?: { type?: string; key?: string }; envKey?: string }): {
  key?: string
  source?: "auth" | "env"
} {
  if (input.stored?.type === "api" && input.stored.key?.trim()) {
    return { key: input.stored.key, source: "auth" }
  }
  if (input.envKey?.trim()) return { key: input.envKey, source: "env" }
  return {}
}

function modelConfig(model: CommandCodeModelEntry) {
  const reasoning = REASONING_MODELS.has(model.id)
  return {
    id: model.id,
    name: model.name,
    reasoning,
    temperature: true,
    tool_call: true,
    attachment: false,
    modalities: { input: ["text"], output: ["text"] },
    limit: { context: model.contextLength, output: Math.min(model.contextLength, COMMANDCODE_MAX_OUTPUT_TOKENS) },
    variants: reasoning
      ? Object.fromEntries(
          ["low", "medium", "high", "xhigh", "max"].map((effort) => [effort, { reasoningEffort: effort }]),
        )
      : {},
  }
}

function configureProvider(config: Config) {
  const target = config as Config & { provider?: Record<string, any> }
  target.provider ??= {}
  const current = target.provider[COMMANDCODE_PROVIDER_ID] ?? {}

  void refreshCommandCodeCatalog()
  const catalog = readCachedCatalog() ?? fallbackCatalog()
  target.provider[COMMANDCODE_PROVIDER_ID] = {
    ...current,
    name: current.name ?? "Command Code",
    api: current.api ?? COMMANDCODE_API_BASE,
    npm: current.npm ?? COMMANDCODE_PACKAGE,
    env: current.env ?? ["COMMANDCODE_API_KEY"],
    models: Object.fromEntries(catalog.map((model) => [model.id, modelConfig(model)])),
  }
  log.info("configured Command Code provider", { count: catalog.length })
}

export const CommandCodePlugin: Plugin = async () => {
  const hooks: Hooks = {
    auth: {
      provider: COMMANDCODE_PROVIDER_ID,
      methods: [
        {
          type: "api",
          label: "Command Code API key",
        },
      ],
    },
    config: async (config) => {
      configureProvider(config)
    },
  }
  return hooks
}

export const commandCodeCustomLoader = (dep: {
  auth: (id: string) => Effect.Effect<{ type?: string; key?: string } | undefined>
  env: () => Effect.Effect<Record<string, string | undefined>>
}) =>
  Effect.fnUntraced(function* () {
    const stored = yield* dep.auth(COMMANDCODE_PROVIDER_ID)
    const env = yield* dep.env()
    const resolved = resolveCommandCodeRuntimeAuth({
      stored,
      envKey: env.COMMANDCODE_API_KEY,
    })
    const fileKey = readCommandCodeAuthFile()
    log.info("resolved Command Code runtime auth", {
      source: resolved.source ?? "none",
      autoload: !!resolved.key,
      hasCliAuthFile: !!fileKey,
    })
    return {
      autoload: !!resolved.key,
      options: resolved.key ? { apiKey: resolved.key } : {},
    }
  })
