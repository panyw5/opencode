import { describe, expect, test } from "bun:test"
import { composeSshTarget, parseSshOptions, splitSshTarget, sshTargetFieldsError } from "./target"

describe("ssh target fields", () => {
  test("round-trips every supported target shape", () => {
    for (const target of ["host", "alias.example", "me@host", "host:2222", "me@host:2222"]) {
      expect(composeSshTarget(splitSshTarget(target))).toBe(target)
    }
  })

  test("splits user, host and port", () => {
    expect(splitSshTarget("me@10.0.0.2:22")).toEqual({ user: "me", host: "10.0.0.2", port: "22" })
    expect(splitSshTarget("box")).toEqual({ user: "", host: "box", port: "" })
  })

  test("validates fields", () => {
    expect(sshTargetFieldsError({ host: "", user: "", port: "" })).toBe("settings.ssh.error.host")
    expect(sshTargetFieldsError({ host: "a b", user: "", port: "" })).toBe("settings.ssh.error.host")
    expect(sshTargetFieldsError({ host: "box", user: "a@b", port: "" })).toBe("settings.ssh.error.user")
    expect(sshTargetFieldsError({ host: "box", user: "", port: "70000" })).toBe("settings.ssh.error.port")
    expect(sshTargetFieldsError({ host: "box", user: "me", port: "22" })).toBeNull()
  })
})

describe("parseSshOptions", () => {
  test("accepts the forms users paste from a shell", () => {
    expect(parseSshOptions("-o IPQoS=none -oCompression=yes\nProxyJump=bastion")).toEqual({
      options: ["IPQoS=none", "Compression=yes", "ProxyJump=bastion"],
      invalid: null,
    })
  })

  test("reports the first invalid token", () => {
    expect(parseSshOptions("IPQoS=none -p 22").invalid).toBe("-p")
  })
})
