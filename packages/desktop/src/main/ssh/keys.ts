import { execFile } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync } from "node:fs"
import { chmod, mkdtemp, rename, rm } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"

const exec = promisify(execFile)
export const managedKeyId = (id: string) => /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)

export function createManagedSshKeys(root: string) {
  const prepare = () => {
    if (process.platform === "win32") throw new Error("Managed SSH keys are currently available on macOS and Linux")
    mkdirSync(root, { recursive: true, mode: 0o700 })
    const stat = lstatSync(root)
    if (!stat.isDirectory() || (stat.mode & 0o077) || stat.uid !== process.getuid?.())
      throw new Error("Managed SSH key directory must be private")
  }
  const folder = (id: string) => {
    if (!managedKeyId(id)) throw new Error("Invalid managed SSH key ID")
    const path = join(root, id)
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat?.isDirectory() || (stat.mode & 0o077) || stat.uid !== process.getuid?.())
      throw new Error("Managed SSH key is missing or its folder is not private")
    return path
  }
  const identity = (id: string) => {
    prepare()
    const path = join(folder(id), "id_ed25519")
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat?.isFile() || (stat.mode & 0o077) || stat.uid !== process.getuid?.())
      throw new Error("Managed SSH private key is missing or is not private")
    return path
  }
  const get = (id: string) => {
    const path = identity(id)
    const fd = openSync(`${path}.pub`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    let publicKey: string
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile() || stat.size > 1024) throw new Error("Invalid managed SSH public key file")
      publicKey = readFileSync(fd, "utf8").trim()
    } finally {
      closeSync(fd)
    }
    const match = /^ssh-ed25519 ([A-Za-z0-9+/=]+) ([A-Za-z0-9._@-]{1,64})$/.exec(publicKey)
    if (!match) throw new Error("Invalid managed SSH public key")
    const fingerprint = `SHA256:${createHash("sha256").update(Buffer.from(match[1], "base64")).digest("base64").replace(/=+$/, "")}`
    return { id, label: match[2], publicKey, fingerprint, createdAt: lstatSync(path).birthtimeMs }
  }
  return {
    identity,
    get,
    list() {
      if (process.platform === "win32") return []
      prepare()
      return readdirSync(root).filter(managedKeyId).flatMap((id) => {
        try { return [get(id)] } catch { return [] }
      }).sort((a, b) => b.createdAt - a.createdAt)
    },
    async generate(label: string) {
      if (!/^[A-Za-z0-9._@-]{1,64}$/.test(label)) throw new Error("Use 1–64 letters, digits, dots, @, underscores or hyphens")
      prepare()
      const id = randomUUID()
      const tmp = await mkdtemp(join(root, ".new-"))
      try {
        const path = join(tmp, "id_ed25519")
        await exec("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", label, "-f", path], { timeout: 10_000 })
        await chmod(path, 0o600)
        await rename(tmp, join(root, id))
        return get(id)
      } finally {
        await rm(tmp, { recursive: true, force: true })
      }
    },
    async remove(id: string) {
      prepare()
      await rm(folder(id), { recursive: true })
    },
  }
}
