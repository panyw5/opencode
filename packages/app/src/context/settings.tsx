import { createStore, reconcile } from "solid-js/store"
import { createEffect, createMemo } from "solid-js"
import { createSimpleContext } from "@opencode-ai/ui/context"
import type { IconPack } from "@opencode-ai/ui/icon"
import { persisted } from "@/utils/persist"

export interface NotificationSettings {
  agent: boolean
  permissions: boolean
  errors: boolean
}

export interface SoundSettings {
  agentEnabled: boolean
  agent: string
  permissionsEnabled: boolean
  permissions: string
  errorsEnabled: boolean
  errors: string
}

type ModelKey = {
  providerID: string
  modelID: string
}

type AssistantModel = ModelKey | "auto" | "disabled"
export type AutocompleteModel = ModelKey | "auto"

export interface Settings {
  general: {
    autoSave: boolean
    followup: "queue" | "steer"
    showReasoningSummaries: boolean
    showCustomHookParts: boolean
    shellToolPartsExpanded: boolean
    editToolPartsExpanded: boolean
    sessionTabsBar: boolean
  }
  appearance: {
    fontSize: number
    font: string
    zoomLevel: number
    contentWidth: number
    iconPack: IconPack
  }
  keybinds: Record<string, string>
  permissions: {
    autoApprove: boolean
  }
  assistant: {
    model: AssistantModel
  }
  autocomplete: {
    /** Composer ghost-text completion from session context. */
    enabled: boolean
    model: AutocompleteModel
  }
  notifications: NotificationSettings
  sounds: SoundSettings
  sessions: {
    /** Transport for new sessions of advisors that support both ACP and CLI. */
    transport: Record<string, "acp" | "cli">
  }
}

function migrate(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value
  const next = value as Record<string, unknown>
  const general =
    next.general && typeof next.general === "object" && !Array.isArray(next.general)
      ? (next.general as Record<string, unknown>)
      : undefined
  if (!general) return value
  if (general.showReasoningSummaries === true) return value
  return {
    ...next,
    general: {
      ...general,
      showReasoningSummaries: true,
    },
  }
}

const defaultSettings: Settings = {
  general: {
    autoSave: true,
    followup: "steer",
    showReasoningSummaries: true,
    showCustomHookParts: true,
    shellToolPartsExpanded: false,
    editToolPartsExpanded: false,
    sessionTabsBar: true,
  },
  appearance: {
    fontSize: 14,
    font: "ibm-plex-mono",
    zoomLevel: 1,
    contentWidth: 300, // Default max-w-300 (1200px)
    iconPack: "phosphor",
  },
  keybinds: {},
  permissions: {
    autoApprove: false,
  },
  assistant: {
    model: "disabled",
  },
  autocomplete: {
    enabled: false,
    model: "auto",
  },
  notifications: {
    agent: true,
    permissions: true,
    errors: false,
  },
  sounds: {
    agentEnabled: true,
    agent: "staplebops-01",
    permissionsEnabled: true,
    permissions: "staplebops-02",
    errorsEnabled: true,
    errors: "nope-03",
  },
  sessions: {
    transport: {},
  },
}

const monoFallback =
  'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace'

const monoFonts: Record<string, string> = {
  "ibm-plex-mono": `"IBM Plex Mono", "BlexMono Nerd Font Mono", "IBM Plex Mono Fallback", ${monoFallback}`,
  "cascadia-code": `"Cascadia Code Nerd Font", "Cascadia Code NF", "Cascadia Mono NF", "IBM Plex Mono", "IBM Plex Mono Fallback", ${monoFallback}`,
  "fira-code": `"Fira Code Nerd Font", "FiraMono Nerd Font", "FiraMono Nerd Font Mono", "IBM Plex Mono", "IBM Plex Mono Fallback", ${monoFallback}`,
  hack: `"Hack Nerd Font", "Hack Nerd Font Mono", "IBM Plex Mono", "IBM Plex Mono Fallback", ${monoFallback}`,
  inconsolata: `"Inconsolata Nerd Font", "Inconsolata Nerd Font Mono","IBM Plex Mono", "IBM Plex Mono Fallback", ${monoFallback}`,
  "intel-one-mono": `"Intel One Mono Nerd Font", "IntoneMono Nerd Font", "IntoneMono Nerd Font Mono", "IBM Plex Mono", "IBM Plex Mono Fallback", ${monoFallback}`,
  iosevka: `"Iosevka Nerd Font", "Iosevka Nerd Font Mono", "IBM Plex Mono", "IBM Plex Mono Fallback", ${monoFallback}`,
  "jetbrains-mono": `"JetBrains Mono Nerd Font", "JetBrainsMono Nerd Font Mono", "JetBrainsMonoNL Nerd Font", "JetBrainsMonoNL Nerd Font Mono", "IBM Plex Mono", "IBM Plex Mono Fallback", ${monoFallback}`,
  "meslo-lgs": `"Meslo LGS Nerd Font", "MesloLGS Nerd Font", "MesloLGM Nerd Font", "IBM Plex Mono", "IBM Plex Mono Fallback", ${monoFallback}`,
  "roboto-mono": `"Roboto Mono Nerd Font", "RobotoMono Nerd Font", "RobotoMono Nerd Font Mono", "IBM Plex Mono", "IBM Plex Mono Fallback", ${monoFallback}`,
  "source-code-pro": `"Source Code Pro Nerd Font", "SauceCodePro Nerd Font", "SauceCodePro Nerd Font Mono", "IBM Plex Mono", "IBM Plex Mono Fallback", ${monoFallback}`,
  "ubuntu-mono": `"Ubuntu Mono Nerd Font", "UbuntuMono Nerd Font", "UbuntuMono Nerd Font Mono", "IBM Plex Mono", "IBM Plex Mono Fallback", ${monoFallback}`,
  "geist-mono": `"GeistMono Nerd Font", "GeistMono Nerd Font Mono", "IBM Plex Mono", "IBM Plex Mono Fallback", ${monoFallback}`,
}

export function monoFontFamily(font: string | undefined) {
  return monoFonts[font ?? defaultSettings.appearance.font] ?? monoFonts[defaultSettings.appearance.font]
}

function withFallback<T>(read: () => T | undefined, fallback: T) {
  return createMemo(() => read() ?? fallback)
}

const ICON_PACKS = new Set<IconPack>(["legacy", "phosphor", "tabler", "lucide"])

function normalizeIconPack(value: unknown): IconPack | undefined {
  if (typeof value !== "string") return undefined
  return ICON_PACKS.has(value as IconPack) ? (value as IconPack) : undefined
}

let font: Promise<typeof import("@opencode-ai/ui/font-loader")> | undefined

function loadFont() {
  font ??= import("@opencode-ai/ui/font-loader")
  return font
}

export const { use: useSettings, provider: SettingsProvider } = createSimpleContext({
  name: "Settings",
  init: () => {
    const [store, setStore, _, ready] = persisted(
      {
        key: "settings.v3",
        migrate,
      },
      createStore<Settings>(defaultSettings),
    )

    createEffect(() => {
      if (typeof document === "undefined") return
      const id = store.appearance?.font ?? defaultSettings.appearance.font
      // createStore can mutate its initial object; it is not a stable default
      // to compare against. The loader already skips the built-in font.
      void loadFont().then((x) => x.ensureMonoFont(id))
      document.documentElement.style.setProperty("--font-family-mono", monoFontFamily(id))
    })

    createEffect(() => {
      if (typeof document === "undefined") return
      const fontSize = store.appearance?.fontSize ?? defaultSettings.appearance.fontSize
      document.documentElement.style.setProperty("--font-size-base", `${fontSize}px`)
    })

    createEffect(() => {
      if (typeof document === "undefined") return
      const width = store.appearance?.contentWidth ?? defaultSettings.appearance.contentWidth
      // Apply 0.8 scaling factor to reduce default width (1200px -> 960px)
      const effectiveWidth = width * 0.8
      // Convert to rem units (width units are in 0.25rem spacing scale)
      const cssWidth = `${effectiveWidth * 0.25}rem`
      document.documentElement.style.setProperty("--session-content-width", cssWidth)
      console.debug(`[settings] applyContentWidth setting=${width} css=${cssWidth}`)
    })

    return {
      ready,
      get current() {
        return store
      },
      general: {
        autoSave: withFallback(() => store.general?.autoSave, defaultSettings.general.autoSave),
        setAutoSave(value: boolean) {
          setStore("general", "autoSave", value)
        },
        followup: withFallback(() => store.general?.followup, defaultSettings.general.followup),
        setFollowup(value: "queue" | "steer") {
          setStore("general", "followup", value)
        },
        showReasoningSummaries: withFallback(
          () => store.general?.showReasoningSummaries,
          defaultSettings.general.showReasoningSummaries,
        ),
        setShowReasoningSummaries(value: boolean) {
          setStore("general", "showReasoningSummaries", value)
        },
        showCustomHookParts: withFallback(
          () => store.general?.showCustomHookParts,
          defaultSettings.general.showCustomHookParts,
        ),
        setShowCustomHookParts(value: boolean) {
          setStore("general", "showCustomHookParts", value)
        },
        shellToolPartsExpanded: withFallback(
          () => store.general?.shellToolPartsExpanded,
          defaultSettings.general.shellToolPartsExpanded,
        ),
        setShellToolPartsExpanded(value: boolean) {
          setStore("general", "shellToolPartsExpanded", value)
        },
        editToolPartsExpanded: withFallback(
          () => store.general?.editToolPartsExpanded,
          defaultSettings.general.editToolPartsExpanded,
        ),
        setEditToolPartsExpanded(value: boolean) {
          setStore("general", "editToolPartsExpanded", value)
        },
        sessionTabsBar: withFallback(() => store.general?.sessionTabsBar, defaultSettings.general.sessionTabsBar),
        setSessionTabsBar(value: boolean) {
          setStore("general", "sessionTabsBar", value)
        },
      },
      appearance: {
        fontSize: withFallback(() => store.appearance?.fontSize, defaultSettings.appearance.fontSize),
        setFontSize(value: number) {
          setStore("appearance", "fontSize", value)
        },
        font: withFallback(() => store.appearance?.font, defaultSettings.appearance.font),
        setFont(value: string) {
          setStore("appearance", "font", value)
        },
        zoomLevel: createMemo(() => store.appearance?.zoomLevel ?? defaultSettings.appearance.zoomLevel),
        setZoomLevel(value: number) {
          setStore("appearance", "zoomLevel", value)
        },
        contentWidth: createMemo(() => store.appearance?.contentWidth ?? defaultSettings.appearance.contentWidth),
        setContentWidth(value: number) {
          const previous = store.appearance?.contentWidth ?? defaultSettings.appearance.contentWidth
          console.debug(`[settings] setContentWidth previous=${previous} next=${value}`)
          setStore("appearance", "contentWidth", value)
        },
        iconPack: withFallback(
          () => normalizeIconPack(store.appearance?.iconPack),
          defaultSettings.appearance.iconPack,
        ),
        setIconPack(value: IconPack) {
          console.debug(`[settings] setIconPack next=${value}`)
          setStore("appearance", "iconPack", value)
        },
      },
      keybinds: {
        get: (action: string) => store.keybinds?.[action],
        set(action: string, keybind: string) {
          setStore("keybinds", action, keybind)
        },
        reset(action: string) {
          setStore("keybinds", (current) => {
            if (!Object.prototype.hasOwnProperty.call(current, action)) return current
            const next = { ...current }
            delete next[action]
            return next
          })
        },
        resetAll() {
          setStore("keybinds", reconcile({}))
        },
      },
      permissions: {
        autoApprove: withFallback(() => store.permissions?.autoApprove, defaultSettings.permissions.autoApprove),
        setAutoApprove(value: boolean) {
          setStore("permissions", "autoApprove", value)
        },
      },
      assistant: {
        model: withFallback(() => store.assistant?.model, defaultSettings.assistant.model),
        setModel(value: AssistantModel) {
          setStore("assistant", "model", value)
        },
      },
      autocomplete: {
        enabled: withFallback(() => store.autocomplete?.enabled, defaultSettings.autocomplete.enabled),
        setEnabled(value: boolean) {
          console.debug(`[settings] setAutocompleteEnabled next=${value}`)
          if (!store.autocomplete) setStore("autocomplete", { ...defaultSettings.autocomplete })
          setStore("autocomplete", "enabled", value)
        },
        model: withFallback(() => store.autocomplete?.model, defaultSettings.autocomplete.model),
        setModel(value: AutocompleteModel) {
          console.debug(
            `[settings] setAutocompleteModel next=${typeof value === "object" ? `${value.providerID}/${value.modelID}` : value}`,
          )
          if (!store.autocomplete) setStore("autocomplete", { ...defaultSettings.autocomplete })
          setStore("autocomplete", "model", value)
        },
      },
      notifications: {
        agent: withFallback(() => store.notifications?.agent, defaultSettings.notifications.agent),
        setAgent(value: boolean) {
          setStore("notifications", "agent", value)
        },
        permissions: withFallback(() => store.notifications?.permissions, defaultSettings.notifications.permissions),
        setPermissions(value: boolean) {
          setStore("notifications", "permissions", value)
        },
        errors: withFallback(() => store.notifications?.errors, defaultSettings.notifications.errors),
        setErrors(value: boolean) {
          setStore("notifications", "errors", value)
        },
      },
      sounds: {
        agentEnabled: withFallback(() => store.sounds?.agentEnabled, defaultSettings.sounds.agentEnabled),
        setAgentEnabled(value: boolean) {
          setStore("sounds", "agentEnabled", value)
        },
        agent: withFallback(() => store.sounds?.agent, defaultSettings.sounds.agent),
        setAgent(value: string) {
          setStore("sounds", "agent", value)
        },
        permissionsEnabled: withFallback(
          () => store.sounds?.permissionsEnabled,
          defaultSettings.sounds.permissionsEnabled,
        ),
        setPermissionsEnabled(value: boolean) {
          setStore("sounds", "permissionsEnabled", value)
        },
        permissions: withFallback(() => store.sounds?.permissions, defaultSettings.sounds.permissions),
        setPermissions(value: string) {
          setStore("sounds", "permissions", value)
        },
        errorsEnabled: withFallback(() => store.sounds?.errorsEnabled, defaultSettings.sounds.errorsEnabled),
        setErrorsEnabled(value: boolean) {
          setStore("sounds", "errorsEnabled", value)
        },
        errors: withFallback(() => store.sounds?.errors, defaultSettings.sounds.errors),
        setErrors(value: string) {
          setStore("sounds", "errors", value)
        },
      },
      sessions: {
        transport: (advisor: string) => store.sessions?.transport?.[advisor],
        setTransport(advisor: string, value: "acp" | "cli") {
          console.debug(`[settings] setSessionTransport advisor=${advisor} transport=${value}`)
          if (!store.sessions) setStore("sessions", { transport: {} })
          setStore("sessions", "transport", advisor, value)
        },
      },
    }
  },
})
