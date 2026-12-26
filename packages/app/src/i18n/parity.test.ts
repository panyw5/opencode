import { describe, expect, test } from "bun:test"
import { installationTranslationKeys } from "../pages/install-actions-state"
import { dict as en } from "./en"
import { dict as ar } from "./ar"
import { dict as br } from "./br"
import { dict as bs } from "./bs"
import { dict as da } from "./da"
import { dict as de } from "./de"
import { dict as es } from "./es"
import { dict as fr } from "./fr"
import { dict as ja } from "./ja"
import { dict as ko } from "./ko"
import { dict as no } from "./no"
import { dict as pl } from "./pl"
import { dict as ru } from "./ru"
import { dict as th } from "./th"
import { dict as zh } from "./zh"
import { dict as zht } from "./zht"
import { dict as tr } from "./tr"
import { dict as uk } from "./uk"

const locales = [ar, br, bs, da, de, es, fr, ja, ko, no, pl, ru, th, tr, zh, zht]
const keys = ["command.session.previous.unseen", "command.session.next.unseen"] as const
const searchIndexKeys = [
  "settings.general.section.searchIndex",
  "settings.general.searchIndex.title",
  "settings.general.searchIndex.description",
  "settings.general.searchIndex.status.loading",
  "settings.general.searchIndex.status.disabled",
  "settings.general.searchIndex.status.unavailable",
  "settings.general.searchIndex.status.complete",
  "settings.general.searchIndex.status.buildingUnknown",
  "settings.general.searchIndex.status.building",
  "settings.general.searchIndex.progress.label",
  "settings.general.searchIndex.action.enable",
  "settings.general.searchIndex.action.disable",
  "settings.general.searchIndex.action.rebuild",
] as const
const editKeys = [
  "session.fileTab.edit.mode",
  "session.fileTab.edit.view",
  "session.fileTab.edit.unsaved",
  "session.fileTab.edit.saving",
  "session.fileTab.edit.revert",
  "session.fileTab.edit.saveFailed",
  "session.fileTab.edit.conflict",
  "session.fileTab.edit.conflictNotice",
  "session.fileTab.edit.reload",
  "session.fileTab.edit.overwrite",
  "session.fileTab.toc.title",
  "session.fileTab.style.title",
  "session.fileTab.style.fontSize",
  "session.fileTab.style.lineHeight",
  "session.fileTab.style.wrap",
  "session.fileTab.style.smaller",
  "session.fileTab.style.larger",
  "session.fileTab.style.tighter",
  "session.fileTab.style.looser",
  "session.fileTab.style.format",
  "session.fileTab.style.formatAction",
  "session.fileTab.style.formatting",
  "session.fileTab.style.formatUnsupported",
  "session.fileTab.style.formatFailed",
  "session.fileTab.style.formatClean",
] as const
const toolbarKeys = [
  "session.fileTab.toolbar.breadcrumb",
  "session.fileTab.toolbar.more",
  "session.fileTab.toolbar.wrap",
  "session.fileTab.toolbar.copyContent",
  "session.fileTab.toolbar.download",
  "session.fileTab.toolbar.copyPath",
  "session.fileTab.toolbar.search",
  "session.fileTab.toolbar.revealFinder",
  "session.fileTab.toolbar.revealExplorer",
  "session.fileTab.toolbar.revealFileManager",
  "session.fileTab.toolbar.openInBrowser",
  "session.fileTab.toolbar.maximize",
  "session.fileTab.toolbar.copiedContent",
  "session.fileTab.toolbar.copiedPath",
  "session.fileTab.toolbar.downloadFailed",
  "session.fileTab.toolbar.empty",
] as const

describe("i18n parity", () => {
  test("English, Simplified Chinese, and Traditional Chinese cover exactly the installation keys", () => {
    const expected = [...installationTranslationKeys].sort()
    for (const locale of [en, zh, zht]) {
      expect(
        Object.keys(locale)
          .filter((key) => key.startsWith("config.extensions.install."))
          .sort(),
      ).toEqual(expected)
      for (const key of installationTranslationKeys) expect(locale[key].trim()).not.toBe("")
    }
    for (const locale of [zh, zht]) {
      for (const key of installationTranslationKeys) expect(locale[key]).not.toBe(en[key])
    }
  })
  test("all non-English locales translate project task status controls", () => {
    for (const locale of [...locales, uk]) {
      for (const key of [
        "projectTask.status.open",
        "projectTask.status.inProgress",
        "projectTask.status.done",
      ] as const) {
        expect(locale[key]).toBeDefined()
        expect(locale[key]).not.toBe(en[key])
      }
    }
  })
  test("non-English locales translate targeted unseen session keys", () => {
    for (const locale of locales) {
      for (const key of keys) {
        expect(locale[key]).toBeDefined()
        expect(locale[key]).not.toBe(en[key])
      }
    }
  })

  test("non-English locales translate the skill pill label", () => {
    for (const locale of [...locales, uk]) {
      expect(locale["prompt.skill.pill"]).toBeDefined()
      expect(locale["prompt.skill.pill"]).not.toBe(en["prompt.skill.pill"])
    }
  })

  test("non-English locales translate file preview toolbar keys", () => {
    expect(
      Object.keys(en)
        .filter((key) => key.startsWith("session.fileTab.toolbar."))
        .sort(),
    ).toEqual([...toolbarKeys].sort())
    for (const locale of [...locales, uk]) {
      for (const key of toolbarKeys) {
        expect(locale[key]?.trim()).toBeTruthy()
        expect(locale[key]).not.toBe(en[key])
      }
    }
  })

  test("non-English locales translate file edit and outline keys", () => {
    for (const locale of [...locales, uk]) {
      for (const key of editKeys) {
        expect(locale[key]?.trim()).toBeTruthy()
        expect(locale[key]).not.toBe(en[key])
      }
    }
  })

  test("non-English locales translate global search settings", () => {
    for (const locale of locales) {
      for (const key of searchIndexKeys) {
        expect(locale[key]).toBeDefined()
        expect(locale[key]).not.toBe(en[key])
      }
    }
  })
})
