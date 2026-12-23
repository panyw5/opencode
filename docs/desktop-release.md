# Desktop release operations

## Scope and safety

Desktop builds and release preparation are separate manual operations, restricted to
`panyw5/opencode`. A build never creates a GitHub release. Release preparation defaults
to **artifact-only**; disabling that option creates an **unpublished draft** only.
No workflow or local command publishes a release or overwrites an existing release or
asset.

Use the same exact commit SHA for all three builds and release preparation. For
GitHub-hosted builds, use the same branch/ref and exact commit SHA for all three build
workflows and do not advance that branch between runs; use a stable ref when necessary.
The release preparation script checks its own commit (`RELEASE_COMMIT`, falling back to
`GITHUB_SHA`), and the local macOS arm64 build must also be checked out at that exact
commit with a clean worktree. All manifests must carry the same `repo`, `commit`, and
`version`.

## Build

### GitHub-hosted builds

1. Dispatch `build-macos-x64.yml`, `build-macos-arm64.yml`, and
   `build-windows-desktop.yml` on that commit.
2. Leave each optional version empty to use the committed `VERSION`, or supply the
   same valid semver (an initial `v` is accepted) to all three. Invalid explicit
   versions fail rather than silently falling back. Windows uses `sync-version.ts`
   and exports the resulting `OPENCODE_VERSION` for filenames, sidecar, and updater
   metadata.
3. Wait for all runs to complete successfully. Windows must pass signing, real
   installation/restart smoke tests, installed sidecar version verification, and
   fork updater checks before uploading its manifest.
4. Record the three numeric **run IDs**, not job IDs or run numbers. Reruns must
   have a manifest corresponding to the run's current `run_attempt`.

Build artifacts are retained for 14 days. The exact names are
`opencode-desktop-macos-x64`, `opencode-desktop-macos-arm64`, and
`opencode-desktop-windows-x64`. Each includes its architecture-specific manifest.
Artifact expiration or duplicate matching artifact names fails release preparation.

Builds copy only the declared payloads into a clean staging directory before
creating a manifest. Builder output directories and external `.blockmap` files
are not release assets in this contract. macOS metadata is regenerated against
the final stapled DMG and the verified ZIP. Windows updates retain the existing
full-installer download behavior; missing external blockmaps may cause differential
download to fall back to a full download. That fallback has been inspected in the
installed updater source, not verified by a real Windows update in this iteration.

CI sidecar `--single` builds use `--skip-install` after the frozen native install,
avoiding a second all-OS/all-CPU dependency installation. Non-CI builds keep their
existing installation behavior. Native dependency availability remains a real
platform build validation requirement.

### Local macOS arm64 build

macOS arm64 may be built, signed, notarized, and staged locally instead of using the
GitHub-hosted arm64 run. This path requires local Apple signing/notarization
credentials stored in the macOS Keychain; no secrets belong in the repository.

Prerequisites on the local arm64 Mac:

- Xcode command line tools providing `xcrun notarytool`, `codesign`, `stapler`,
  `spctl`, and `hdiutil`.
- A `Developer ID Application` certificate and private key in a persistent Keychain.
- A notarization credential profile stored in a Keychain via `xcrun notarytool
  store-credentials` (Apple ID app-specific password or App Store Connect API key).
  Generate app-specific passwords in the Apple ID account page; never use the Apple ID
  account password and never put the password in the repository or shell history.
- `gh` authenticated with access to `panyw5/opencode` for the x64/Windows run lookups
  and draft creation.

One-time local profile setup example (placeholders replaced locally; values are
suppressed from logs and should be entered interactively):

```bash
# Requires the Developer ID Application identity already present in the Keychain.
export CSC_NAME="<developer-id-common-name-without-prefix> (<TEAM_ID>)"
export CSC_KEYCHAIN="$HOME/Library/Keychains/login.keychain-db"
export APPLE_KEYCHAIN="$HOME/Library/Keychains/login.keychain-db"
export APPLE_KEYCHAIN_PROFILE="opencode-notary-local"

read -r -p "Apple ID: " APPLE_ID
read -s -p "Apple app-specific password: " APPLE_APP_SPECIFIC_PASSWORD
echo
xcrun notarytool store-credentials "$APPLE_KEYCHAIN_PROFILE" \
  --keychain "$APPLE_KEYCHAIN" \
  --apple-id "$APPLE_ID" --team-id "<TEAM_ID>" \
  --password "$APPLE_APP_SPECIFIC_PASSWORD"
unset APPLE_ID APPLE_APP_SPECIFIC_PASSWORD

# Verify both local credentials before building.
security find-identity -v -p codesigning "$CSC_KEYCHAIN" | grep -F "Developer ID Application: $CSC_NAME"
xcrun notarytool history --keychain "$APPLE_KEYCHAIN" --keychain-profile "$APPLE_KEYCHAIN_PROFILE" >/dev/null
```

For an App Store Connect API key instead of an app-specific password, save the
downloaded `.p8` with mode `600` outside the repository (for example under
`~/.config/opencode-release/`) and store it with `notarytool store-credentials`
using `--key`, `--key-id`, and `--issuer`; do not commit it.

Non-secret environment for the local arm64 build:

```bash
export CSC_NAME="<developer-id-common-name-without-prefix> (<TEAM_ID>)"
export CSC_KEYCHAIN="$HOME/Library/Keychains/login.keychain-db"
export APPLE_KEYCHAIN="$HOME/Library/Keychains/login.keychain-db"
export APPLE_KEYCHAIN_PROFILE="opencode-notary-local"
export ARCH=arm64
export RUST_TARGET=aarch64-apple-darwin
export OPENCODE_CHANNEL=prod
export OPENCODE_VERSION="<X.Y.Z>"
export RUNNER_TEMP="$(mktemp -d)"
```

Check out the exact release commit and keep the worktree clean. The pinned commit must
already contain the target `VERSION`; do not leave uncommitted version edits in a
local build:

```bash
git fetch fork
git checkout --detach <BUILD_SHA>
test -z "$(git status --porcelain)" || { echo "worktree must be clean"; exit 1; }
test "$(cat VERSION)" = "<X.Y.Z>" || { echo "VERSION mismatch"; exit 1; }
bun install --frozen-lockfile
bash script/desktop-macos.sh import-local
bash script/desktop-macos.sh build
bash script/desktop-macos.sh verify
bash script/desktop-macos.sh cleanup
```

`desktop-macos.sh build` runs `bun run build`, which triggers `prebuild.ts` (including
version synchronization and sidecar preparation) before electron-builder signs the
App. `import-local` validates the existing persistent Keychain identity and notary
profile and does not create or delete a temporary keychain. `build` also verifies the
source `VERSION`, `RUST_TARGET`, and signing identity before packaging. Never skip
`desktop-macos.sh verify`: it requires valid deep signing, Gatekeeper assessment,
stapled notarization tickets, the expected Mach-O architectures, sidecar version,
and the fork updater owner/repo.

Stage the verified flat files and create the local manifest (files must be regular,
non-symlinked flat files; no builder `.blockmap` or app directory belongs here):

```bash
STAGING="$(mktemp -d)"
cp "packages/desktop/dist/OpenCode_${OPENCODE_VERSION}_aarch64.dmg" "$STAGING/"
cp "packages/desktop/dist/opencode-desktop-mac-arm64.zip" "$STAGING/"
cp "packages/desktop/dist/latest-mac-arm64.yml" "$STAGING/"
bun script/desktop-artifacts.ts create --source local --platform macos --arch arm64 \
  --repo panyw5/opencode --commit <BUILD_SHA> --version "<X.Y.Z>" --directory "$STAGING"
```

The local manifest contains `"source": "local"` and omits `runId`/`runAttempt`. Keep
the staging directory outside `desktop-release/`.

## Validate first, then create a draft

### GitHub-hosted path

Dispatch `prepare-desktop-release.yml` with:

| Input                | Value                                               |
| -------------------- | --------------------------------------------------- |
| `version`            | Required exact semver, e.g. `v1.2.1`                |
| `macos_x64_run_id`   | Required successful manual x64 build run ID         |
| `macos_arm64_run_id` | Required successful manual arm64 build run ID       |
| `windows_run_id`     | Required successful manual Windows x64 build run ID |
| `artifact_only`      | Keep `true` for the initial validation              |

The script uses `gh` REST to check repository/head repository, workflow identity,
manual dispatch, completion/success, exact commit, and current attempt. Each exact
artifact is downloaded once into a separate staging directory. Missing manifests,
unexpected files, symlinks, unsafe basenames, version/provenance mismatch, size or
SHA-512 mismatch, invalid updater references, and asset collisions all fail closed.
Only verified files are copied into a flat asset directory. The shared helper merges
both validated macOS updater documents into one `latest-mac.yml`.

Download and inspect the consolidated `opencode-desktop-release-<input version>`
artifact and its small `provenance.json`. Consolidated artifacts are retained for
**3 days**, uncompressed. Artifact-only mode does not read or mutate release/tag state.

### Local macOS arm64 path

A GitHub-hosted workflow cannot read a file from the local Mac. Run the same
preparation script locally on macOS with the local arm64 directory; it still validates
the x64 and Windows GitHub runs and downloads their artifacts exactly once:

```bash
export GITHUB_REPOSITORY="panyw5/opencode"
export RELEASE_COMMIT="<BUILD_SHA>"
export RELEASE_VERSION="<X.Y.Z>"
export MACOS_X64_RUN_ID="<x64-run-id>"
export WINDOWS_RUN_ID="<windows-run-id>"
export MACOS_ARM64_LOCAL_DIR="<absolute-path-to-arm64-staging>"
export ARTIFACT_ONLY=true
bun script/desktop-release.ts
```

The local arm64 source and `MACOS_ARM64_RUN_ID` are mutually exclusive; set
`MACOS_ARM64_RUN_ID` instead to use the GitHub-hosted arm64 path. `MACOS_ARM64_LOCAL_DIR`
must point outside `desktop-release/` staging and contain exactly the verified flat
arm64 files and `manifest-macos-arm64.json` produced by `desktop-artifacts.ts create
--source local`. The local source is verified by `verifyManifest` (source, exact
filenames, hashes/sizes, updater YAML, no extra files or symlinks) and must match the
same `repo`, `commit`, and `version` as the x64/Windows builds. Local mode records
`"source": "local"` in `provenance.json` instead of forging a GitHub run ID or
artifactId; it does not independently attest local code signing/notarization beyond
the mandatory `desktop-macos.sh verify` performed before staging.

For the draft step after reviewing the `artifact-only` result, rerun the same local
command with `ARTIFACT_ONLY=false` on the same commit, version, and local staging
directory. Existing releases (including drafts) are always rejected; no uploads or
tags are clobbered. If a lightweight or annotated tag already exists, it must resolve
to the exact verified commit. Draft creation and asset upload are not transactional: a
failed upload can leave a partial draft that must be inspected and resolved explicitly.
Publishing, cleanup, and any remote workflow dispatch require separate operator
authorization.

## Shared artifact helper integration contract

`script/desktop-release.ts` calls the shared helper, not a second YAML parser/merger.
It integrates the helper's concrete exports:

```ts
verifyManifest(directory, {
  repo, commit, version, platform, arch, source?, runId?, runAttempt?,
}): Promise<Manifest>

mergeMacMetadata(
  x64Directory, arm64Directory, outputDirectory, x64Contract, arm64Contract,
): Promise<string>
```

`Contract` provenance:

- GitHub source: `source` omitted or `"github"`; `runId` and `runAttempt` are required
  positive decimal strings. New manifests include `"source": "github"`; older GitHub
  manifests without `source` remain readable and are treated as GitHub provenance.
- Local source: `source: "local"`; only `platform: "macos"` and `arch: "arm64"` are
  accepted; `runId`/`runAttempt` must be absent from both contract and manifest.
- `provenance.json` GitHub entries retain `runId`, `runAttempt`, and `artifactId`;
  local entries contain `source: "local"` and omit GitHub run/artifactId fields.

`verifyManifest` validates the full manifest and updater contract, including source,
exact versioned platform/architecture filenames, SHA-512 and size, `files[].url`,
legacy `path`/`sha512`, rejection of traversal/absolute paths/external URLs and
unlisted references. `mergeMacMetadata` consumes verified manifests/YAMLs, writes only
`outputDirectory/latest-mac.yml`, retains both architectures' verified entries
(including the `arm64` ZIP token), and rejects conflicting versions/repositories/commits.
API changes must be adapted at this boundary; never bypass verification to make a
legacy artifact pass.

The manifest format is schema version `1`. A GitHub manifest has `schemaVersion`,
`repo`, `commit`, `version`, `platform`, `arch`, `runId`, `runAttempt`, and `files`;
a local arm64 manifest has `schemaVersion`, `repo`, `commit`, `version`, `platform`,
`arch`, `source: "local"`, and `files`. `repo` and `commit` are shared, `files` is
`[{ basename, size, sha512 }]` with base64 SHA-512 matching electron-updater; files list
payload files including updater metadata, but not the manifest itself. The manifest is
`manifest-<platform>-<arch>.json`.

## Migration and dependency blockers

Old artifacts without manifests are **not supported**. Rebuild all three targets at
the same commit using the new workflows or the local arm64 build contract; do not
synthesize provenance for old runs or accept artifacts from the former combined macOS
workflow.

Bun is selected from root `package.json`; dependencies install using
`bun install --frozen-lockfile` before version synchronization. If the committed
lockfile is out of sync or platform installation fails, treat that as a blocker. Do
not regenerate the lockfile in CI or fall back to an unfrozen install. Shared helper
availability, sidecar build dependency behavior, genuine Windows installation,
macOS signing/notarization, and GitHub permissions require separate validation; local
static checks do not establish remote release readiness.

Local signing material must stay in macOS Keychain (identity + private key, and
notarization profile); never commit `.p12`, `.p8`, passwords, or Keychain exports.
Keep an encrypted offline backup of the `.p12` outside the repository, keep non-secret
config outside the repository with restricted permissions, and do not let cleanup
delete persistent Keychain items. Local builds must still run `prebuild.ts` via
`bun run build`; do not package a stale sidecar by calling electron-builder directly.
