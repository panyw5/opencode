import { describe, expect, test } from "bun:test"

const source = (path: string) => Bun.file(new URL(path, import.meta.url)).text()

describe("extension configuration entry", () => {
  test("uses the config page rather than a settings dialog tab", async () => {
    const dialog = await source("../components/dialog-settings.tsx")
    expect(dialog).not.toContain('value="extensions"')
    expect(dialog).not.toContain("SettingsExtensions")
    const config = await source("./config.tsx")
    expect(config).toContain('section === "extensions"')
    expect(config).toContain("<ConfigShellLayout")
    expect(config).toContain("<ConfigExtensionDetail")
    const detail = await source("./config-extension-detail.tsx")
    expect(detail).toContain("<ConfigExtensionSettings")
    expect(detail).toContain("<ConfigExtensionActions")
    expect(config).toContain("extensionSelectionKey(extensionHost.extensions())")
  })

  test("shares the real config shell for pending lazy/directory states", async () => {
    const shell = await source("./config-shell.tsx")
    expect(shell).toContain('id: "extensions"')
    expect(shell).toContain('titleKey: "config.extensions.title"')
    expect(shell).toContain('id: "im"')
    expect(shell).toContain('data-component="config-page"')
    expect(shell).toContain("data-loading-source={props.loadingSource}")
    expect(shell).toContain('aria-busy={props.loadingSource ? "true" : undefined}')
    expect(shell).toContain('language.t("common.loading")')

    const app = await source("../app.tsx")
    expect(app).not.toContain("ConfigLoadingShell")
    expect(app).not.toContain("CONFIG_FALLBACK_SECTIONS")
    expect(app).toContain('<ConfigShellPending source="directory" />')
    expect(app).toContain('<ConfigShellPending source="suspense" />')

    const prefetch = await source("../utils/prefetch-config.ts")
    expect(prefetch).toContain("LazyConfigPage.preload()")
  })
})
