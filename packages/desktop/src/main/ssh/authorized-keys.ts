import { runSsh, type SshTarget } from "./exec"

export const INSTALL_KEY = String.raw`
set -eu
umask 077
IFS= read -r key
blob=${"${key#ssh-ed25519 }"}; blob=${"${blob%% *}"}
d="$HOME/.ssh"; f="$d/authorized_keys"
[ ! -L "$d" ] && [ ! -L "$f" ] || exit 1
mkdir -p "$d"
lock="$d/.opencode-key-install"
mkdir "$lock" || exit 1
trap 'rmdir "$lock"' EXIT
[ ! -e "$f" ] || [ -f "$f" ] || exit 1
touch "$f"
if awk -v b="$blob" '!/^\s*#/ { for (i=1;i<NF;i++) if ($i=="ssh-ed25519" && $(i+1)==b) present=1 } END { exit !present }' "$f"; then
  printf 'OPENCODE_KEY present\n'
else
  if [ -s "$f" ] && [ -n "$(tail -c 1 "$f")" ]; then printf '\n' >> "$f"; fi
  printf '%s\n' "$key" >> "$f"
  printf 'OPENCODE_KEY added\n'
fi
`

export async function installSshPublicKey(target: SshTarget, publicKey: string, identityFile: string) {
  if (!target.controlPath || !/^ssh-ed25519 [A-Za-z0-9+/=]+ [A-Za-z0-9._@-]{1,64}$/.test(publicKey))
    throw new Error("Invalid SSH public key installation request")
  const result = await runSsh(target, INSTALL_KEY, { input: `${publicKey}\n` })
  const status = result.stdout.trim().split("\n").at(-1)
  if (result.code !== 0 || (status !== "OPENCODE_KEY present" && status !== "OPENCODE_KEY added"))
    throw new Error("Could not install public key in the remote authorized_keys file")
  const test = await runSsh({ ...target, controlPath: undefined, identityFile }, "true", {
    multiplex: false,
    extraArgs: ["-F", "/dev/null", "-S", "none", "-o", "PreferredAuthentications=publickey", "-o", "IdentityAgent=none"],
  }).catch(() => null)
  return { added: status === "OPENCODE_KEY added", verified: test?.code === 0 }
}
