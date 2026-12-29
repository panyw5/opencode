import { describe, expect, test } from "bun:test"
import { ExtensionInstallationError, installationDiagnosticKey, installationRejection } from "./install-error"

const desktopError = (code: string | undefined, message: string) => Object.assign(new Error(message), { code })

describe("installationRejection", () => {
  test("desktop errors with a backend InstallError code are definite", () => {
    const error = desktopError("conflict", "Extension changed; prepare the operation again")
    expect(installationRejection(error)).toBe("conflict")
    expect(installationDiagnosticKey(error)).toBe("config.extensions.install.diagChanged")
  })

  test("unmapped backend messages still count as definite and fall back to the generic reason", () => {
    const error = desktopError("conflict", "Some new registry conflict")
    expect(installationRejection(error)).toBe("conflict")
    expect(installationDiagnosticKey(error)).toBeUndefined()
  })

  test("whitelisted HTTP diagnostics are definite", () => {
    const error = new ExtensionInstallationError("Extension requires a server restart before replacement")
    expect(installationRejection(error)).toBe("rejected")
    expect(installationDiagnosticKey(error)).toBe("config.extensions.install.diagRestart")
  })

  test("transport failures stay unknown", () => {
    expect(installationRejection(new Error("Extension operation could not be completed"))).toBeUndefined()
    expect(installationRejection(desktopError(undefined, "socket hang up"))).toBeUndefined()
    expect(installationRejection(undefined)).toBeUndefined()
  })
})
