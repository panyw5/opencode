# Desktop release operations

The default is a **verified, unpublished draft** in `panyw5/opencode`. Build Windows x64 and macOS x64 on GitHub Actions while building macOS arm64 on a local Apple Silicon Mac. Validate and assemble all three **locally**: a hosted workflow cannot read local files.

## 1. Pin the source

Check both URLs for `fork` before fetching or pushing. For a build from current `fork/dev`, use the remote commit, not a potentially different local HEAD. Keep unrelated changes in place. If a version change is authorized, run `bun run version:sync X.Y.Z`, review the package and extension changes, commit only the intended files and push only the approved commits to `fork/dev` first.

Run the examples in one Bash session, starting in the repository root. Stop on any failure. Set `VERSION` to the requested semver without `v`.

```bash
set -euo pipefail
git fetch fork dev
BUILD_SHA=$(git rev-parse 'FETCH_HEAD^{commit}')
test "$(git --no-pager show "$BUILD_SHA:VERSION")" = "${VERSION:?set VERSION first}"
BUILD_REF="pre-release-${VERSION}-${BUILD_SHA:0:10}-$(date -u +%Y%m%d%H%M%S)"
BASE=$(mktemp -d)
WT="$BASE/source"
git worktree add --detach "$WT" "$BUILD_SHA"
```

Check authenticated release listings for `v$VERSION` (including drafts) and inspect any existing tag. Stop for a published release or a tag resolving to another commit. For a rebuild, record the old draft ID, target and assets. **Keep it until the replacement passes validation.**

```bash
gh api --paginate repos/panyw5/opencode/releases \
  --jq ".[] | select(.tag_name == \"v$VERSION\") | {id,draft,target_commitish,html_url,assets:[.assets[].name]}"
git ls-remote --tags fork "refs/tags/v$VERSION" "refs/tags/v$VERSION^{}"
```

## 2. Check local signing and pin the dispatch branch

Use native arm64 Node and the Bun version in the pinned root `package.json`. Install Xcode command line tools. Keep the Developer ID Application certificate and private key in Keychain. Set `CSC_NAME` to the certificate name including `(TEAM_ID)` without the `Developer ID Application: ` prefix. For initial setup use `xcrun notarytool store-credentials opencode-notary-local` interactively with the same Keychain. Keep credentials out of source, logs and shell history.

```bash
test "$(uname -m)" = arm64
test "$(node -p process.arch)" = arm64
export CSC_NAME="${CSC_NAME:?set CSC_NAME first}"
export CSC_KEYCHAIN="$HOME/Library/Keychains/login.keychain-db"
export APPLE_KEYCHAIN="$CSC_KEYCHAIN" APPLE_KEYCHAIN_PROFILE=opencode-notary-local
export ARCH=arm64 RUST_TARGET=aarch64-apple-darwin OPENCODE_CHANNEL=prod OPENCODE_VERSION="$VERSION"
RUNNER_TEMP=$(mktemp -d "$BASE/runner.XXXXXX")
export RUNNER_TEMP
bash "$WT/script/desktop-macos.sh" import-local
```

Create a new branch only. Use this block for either build route. Never force-push, dispatch a raw SHA or create a validation tag. Keep the branch fixed through draft verification; removal requires separate approval.

```bash
ref="refs/heads/$BUILD_REF"
existing=$(git ls-remote --heads fork "$ref")
test -z "$existing"
git push fork "${BUILD_SHA}:${ref}"
test "$(git ls-remote --heads fork "$ref" | cut -f1)" = "$BUILD_SHA"
```

## 3. Build in parallel

```bash
gh workflow run build-windows-desktop.yml -R panyw5/opencode --ref "$BUILD_REF" -f version="$VERSION"
gh workflow run build-macos-x64.yml -R panyw5/opencode --ref "$BUILD_REF" -f version="$VERSION"
```

Record the returned numeric **run IDs** as `WIN_RUN_ID` and `X64_RUN_ID`. If missing, require a unique match by workflow, ref, dispatch time, event and SHA. Monitor each with `gh run watch <ID> -R panyw5/opencode --exit-status`. Check the actual run conclusion, not the exit code of a wrapper that prints a final message. Inspect failed jobs before retrying. Leave queued runs alone.

### Local macOS arm64 build

```bash
(
  cd "$WT"
  test "$(git rev-parse HEAD)" = "$BUILD_SHA"
  test -z "$(git status --porcelain)"
  test "$(< VERSION)" = "$VERSION"
  trap 'bash script/desktop-macos.sh cleanup' EXIT
  bun install --frozen-lockfile
  bash script/desktop-macos.sh build
  bash script/desktop-macos.sh verify
)
STAGING=$(mktemp -d "$BASE/arm64.XXXXXX")
DIST="$WT/packages/desktop/dist"
cp "$DIST/OpenCode_${VERSION}_aarch64.dmg" "$DIST/opencode-desktop-mac-arm64.zip" \
  "$DIST/latest-mac-arm64.yml" "$STAGING/"
bun "$WT/script/desktop-artifacts.ts" create --source local --platform macos --arch arm64 \
  --repo panyw5/opencode --commit "$BUILD_SHA" --version "$VERSION" --directory "$STAGING"
```

The [macOS script](../script/desktop-macos.sh) runs `bun run build` including prebuild, embeds updater metadata before signing, notarizes and staples the App, then generates the final ZIP and DMG and notarizes and staples the DMG. Keep the local manifest beside the three staged files. It records `source: local` without GitHub run IDs. The manifest verifies bytes, not notarization; retain the verification logs.

### Acceptance checks

- **Both Macs:** verify the App and ZIP-contained App, main executable and sidecar architecture (`arm64` or `x86_64`), versions, deep signature, Gatekeeper, stapled tickets, safe ZIP paths and final DMG integrity.
- **Windows:** check `package:win`, NSIS installation, restart and installed CLI version. If Azure Artifact Signing was skipped, report **unsigned** even when the job succeeded.
- **All targets:** require frozen installation, the packaged or installed sidecar's `--version` equal to `VERSION`, and updater owner/repo `panyw5/opencode`. Verify hosted runs completed successfully at `BUILD_SHA`. If source changes, rebuild all targets.

## 4. Validate locally, then create the draft

[Release preparation](../script/desktop-release.ts) creates `desktop-release/` under the **current working directory** and rejects an existing directory (`EEXIST`). Use separate empty directories and the same absolute paths and inputs. Each pass independently downloads each hosted artifact once and verifies the current run attempt.

```bash
export GITHUB_REPOSITORY=panyw5/opencode RELEASE_COMMIT="$BUILD_SHA" RELEASE_VERSION="$VERSION"
export MACOS_X64_RUN_ID="${X64_RUN_ID:?}" WINDOWS_RUN_ID="${WIN_RUN_ID:?}"
export MACOS_ARM64_LOCAL_DIR="$STAGING"
unset MACOS_ARM64_RUN_ID
mkdir "$BASE/check" "$BASE/draft"
(cd "$BASE/check" && ARTIFACT_ONLY=true bun "$WT/script/desktop-release.ts")
```

Require `mode=artifact-only; no release or tag changes`. Inspect `$BASE/check/desktop-release/assets/` against the list below. Check `provenance.json` for the repository, SHA, version, platforms, architectures, both run IDs/attempts and local arm64 source. The [artifact helper](../script/desktop-artifacts.ts) verifies exact filenames, sizes, SHA-512 and safe updater references. Confirm `latest-mac.yml` contains both ZIPs with the `arm64` token intact. Stop on any failed check or incomplete download.

**Before creating a draft**, repeat the release and tag checks. If replacing a draft, obtain explicit approval to delete that specific ID and its assets, recheck its identity and draft state, then delete only that draft by ID. Confirm the version is free. Never delete a tag or assume a deleted draft is recoverable.

```bash
(cd "$BASE/draft" && ARTIFACT_ONLY=false bun "$WT/script/desktop-release.ts")
```

Wait for `mode=draft; never published`. Creation and upload are separate operations. On failure, inspect the release list for a partial draft before any retry. Start any retry in a new empty directory.

## 5. Verify the draft and stop

Find the ID in the authenticated list from step 1. An `untagged-*` URL or a 404 from the release-by-tag endpoint is normal for a draft.

```bash
gh api "repos/panyw5/opencode/releases/${DRAFT_ID:?}" \
  --jq '{id,html_url,tag_name,draft,prerelease,target_commitish,assets:[.assets[]|{name,state,size,digest}]}'
```

Require `draft=true`, `tag_name=v$VERSION`, `target_commitish=$BUILD_SHA` and exactly **10 uploaded assets** with positive sizes matching the verified output:

- `OpenCode_X.Y.Z_x64.dmg`, `OpenCode_X.Y.Z_aarch64.dmg`, `OpenCode_X.Y.Z_x64-setup.exe`
- `opencode-desktop-mac-x64.zip`, `opencode-desktop-mac-arm64.zip`
- `latest-mac.yml`, `latest-mac-x64.yml`, `latest-mac-arm64.yml`, `latest.yml`, `provenance.json`

Report the draft URL, ID, SHA, build links, local verification results, binary sizes and signing status. **A draft request ends here.**

For a separately requested public prerelease, obtain explicit approval after reporting verification, including acceptance of any unsigned Windows installer. Recheck the ID, target, assets and signing status. Only then use `gh release edit "v$VERSION" -R panyw5/opencode --draft=false --prerelease --latest=false`. Verify the published flags, assets and final commit after peeling any annotated tag. Never publish a stable release through this procedure.

## Alternative: fully hosted builds

With operator approval, skip local signing, local arm64 build and local assembly. Keep the pinned branch and both x64 runs. Dispatch `build-macos-arm64.yml` with the same ref and version. Record its run ID and apply the same acceptance checks. Do not dispatch the reusable `build-macos-desktop.yml` directly.

Run `prepare-desktop-release.yml` on `BUILD_REF` with `version`, `macos_x64_run_id`, `macos_arm64_run_id`, `windows_run_id` and `artifact_only=true`. Verify the preparation SHA, logs and consolidated `opencode-desktop-release-X.Y.Z` artifact (3 days; source artifacts last 14 days). After the step 4 replacement checks, repeat with only `artifact_only=false` changed. Wait for success and complete step 5.
