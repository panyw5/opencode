import { describe, expect, test } from "bun:test"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { obtainLocalBinary, parseRemoteDaemonOutput, readRemoteConfigContent, stripJsonc } from "./remote-daemon"

describe("stripJsonc", () => {
  test("removes comments and trailing commas but keeps // inside strings", () => {
    const text = `{
      // comment
      "url": "https://example.com/v1", /* block */
      "list": [1, 2,],
    }`
    expect(JSON.parse(stripJsonc(text))).toEqual({ url: "https://example.com/v1", list: [1, 2] })
  })

  test("keeps escaped quotes inside strings", () => {
    expect(JSON.parse(stripJsonc(`{"a": "x\\"//y"}`))).toEqual({ a: 'x"//y' })
  })
})

describe("readRemoteConfigContent", () => {
  test("forwards only provider settings, merging json and jsonc", () => {
    const dir = mkdtempSync(join(tmpdir(), "oc-config-"))
    writeFileSync(join(dir, "opencode.json"), JSON.stringify({ provider: { a: { name: "A" } }, theme: "x" }))
    writeFileSync(
      join(dir, "opencode.jsonc"),
      `{ // local
        "provider": { "b": { "options": { "baseURL": "http://h/v1" } } },
        "disabled_providers": ["c"],
        "agent": { "build": {} },
      }`,
    )
    expect(JSON.parse(readRemoteConfigContent(dir)!)).toEqual({
      provider: { a: { name: "A" }, b: { options: { baseURL: "http://h/v1" } } },
      disabled_providers: ["c"],
    })
  })

  test("returns null without provider settings", () => {
    expect(readRemoteConfigContent(mkdtempSync(join(tmpdir(), "oc-config-")))).toBeNull()
  })
})

describe("parseRemoteDaemonOutput", () => {
  test("takes the last marker line and ignores noise", () => {
    expect(
      parseRemoteDaemonOutput('motd\nOPENCODE_REMOTE {"status":"stopped"}\nOPENCODE_REMOTE {"status":"installed","version":"1"}\n'),
    ).toEqual({ status: "installed", version: "1" })
    expect(parseRemoteDaemonOutput("nothing here")).toBeNull()
  })
})

describe("obtainLocalBinary", () => {
  test("falls back to the dev build when the release has no asset", async () => {
    const devDist = mkdtempSync(join(tmpdir(), "oc-dist-"))
    const bin = join(devDist, "opencode-linux-x64", "bin")
    await Bun.write(join(bin, "opencode"), "#!/bin/sh\n")
    const result = await obtainLocalBinary(
      { version: "1.0.0", asset: "opencode-linux-x64", ext: "tar.gz" },
      { cacheDir: mkdtempSync(join(tmpdir(), "oc-cache-")), devDist, fetch: (async () => new Response("", { status: 404 })) as unknown as typeof fetch },
    )
    expect(result).toEqual({ path: join(bin, "opencode"), origin: "dev" })
  })

  test("fails clearly when neither source has the asset", async () => {
    await expect(
      obtainLocalBinary(
        { version: "1.0.0", asset: "opencode-linux-x64", ext: "tar.gz" },
        { cacheDir: mkdtempSync(join(tmpdir(), "oc-cache-")), fetch: (async () => new Response("", { status: 404 })) as unknown as typeof fetch },
      ),
    ).rejects.toThrow(/No OpenCode 1.0.0 build for opencode-linux-x64/)
  })
})
