import { createSimpleContext } from "@opencode-ai/ui/context"
import { createMemo, onMount } from "solid-js"
import { createStore } from "solid-js/store"
import { apps, type OpenApp, type OS } from "@/components/session/open-app"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import { Persist, persisted } from "@/utils/persist"

function detectOS(platform: ReturnType<typeof usePlatform>): OS {
  if (platform.platform === "desktop" && platform.os) return platform.os
  if (typeof navigator !== "object") return "unknown"
  const value = navigator.platform || navigator.userAgent
  if (/Mac/i.test(value)) return "macos"
  if (/Win/i.test(value)) return "windows"
  if (/Linux/i.test(value)) return "linux"
  return "unknown"
}

export const { provider: OpenAppsProvider, use: useOpenApps } = createSimpleContext({
  name: "OpenApps",
  gate: false,
  init: () => {
    const platform = usePlatform()
    const language = useLanguage()
    const os = detectOS(platform)
    const list = apps(os)
    const [exists, setExists] = createStore<Partial<Record<OpenApp, boolean>>>({})
    const [prefs, setPrefs] = persisted(Persist.global("open.app"), createStore({ app: "finder" as OpenApp }))
    const fileManagerLabel =
      os === "macos"
        ? "session.header.open.finder"
        : os === "windows"
          ? "session.header.open.fileExplorer"
          : "session.header.open.fileManager"
    const fileManager = createMemo(() => ({
      id: "finder" as const,
      label: language.t(fileManagerLabel),
      icon: (os === "windows" ? "file-explorer" : "finder") as "file-explorer" | "finder",
    }))
    const options = createMemo(() => [
      fileManager(),
      ...list.filter((app) => exists[app.id]).map((app) => ({ ...app, label: language.t(app.label) })),
    ])
    const installedPreference = createMemo(() => options().find((app) => app.id === prefs.app) ?? fileManager())
    const preference = createMemo(() => {
      const match = list.find((app) => app.id === prefs.app)
      return match ? { ...match, label: language.t(match.label) } : fileManager()
    })

    onMount(() => {
      const check = platform.checkAppExists
      if (platform.platform !== "desktop" || !check) return
      console.debug(`[open-apps] detect start count=${list.length}`)
      void Promise.all(
        list.map(async (app) => {
          try {
            return [app.id, await check(app.openWith)] as const
          } catch (error) {
            console.debug(`[open-apps] detect failed app=${app.id} error=${String(error)}`)
            return [app.id, false] as const
          }
        }),
      ).then((entries) => {
        setExists(Object.fromEntries(entries))
        console.debug(`[open-apps] detect complete available=${entries.filter(([, found]) => found).length}`)
      })
    })

    return {
      options,
      preference,
      installedPreference,
      select(app: OpenApp) {
        if (options().some((item) => item.id === app)) setPrefs("app", app)
      },
    }
  },
})
