# Our code-server build

Code mode in the desktop app runs code-server (Coder, MIT). We build it
ourselves: the upstream release pinned in `upstream.json`, upstream's own patch
series, then the small Agent Hub series in `patches/`. Our patches only remove
or rename things configuration cannot reach. Features go in the bundled Agent
Hub extension, so a version bump stays a re-apply.

```
upstream.json        upstream repository, tag, commit SHA, our build revision
patches/series       our quilt series, applied after upstream's
patches/*.diff       our patches
scripts/             fetch, apply, package, publish, manifest (run locally on Linux or macOS)
```

## The pin

```json
{ "repository": "coder/code-server", "tag": "v4.146.0", "commit": "<40-char sha>", "revision": 1 }
```

The build is `<upstream version>-ah<revision>`, for example `4.146.0-ah1`.
`fetch.sh` refuses to build if the tag no longer resolves to `commit`.

**Any change to `upstream.json` or `patches/` must produce a new build
version**: bump `revision`. A tag bump also changes the version, but keep
counting revisions rather than resetting them. Published builds are immutable. The Finalize `editor-build` job
fails a change that edits the pin or the patches without a new version, and
the workflow refuses to publish into a prefix that already holds objects.

## How the two series chain

`apply.sh` copies our patches into the checkout's `patches/agent-hub/` and
appends `agent-hub/<name>` lines to upstream's `patches/series`. That makes one
quilt stack: upstream's patches first, ours after, and `quilt push`/`pop`/
`refresh` work across both the way upstream works on its own.

It then applies the whole stack with `quilt push -a --fuzz=0` when quilt is
installed, or with `git apply` per series entry when it is not (upstream's
Windows build does the same; `git apply` never fuzzes). Any reject fails.

Our patches are written against the tree with upstream's patches applied, as
`-p1` diffs from the code-server root (`code-server/...` paths, which quilt
writes). They may touch code-server's own sources (`ci/`, `src/`) and
`lib/vscode/`. Patch options (`foo.diff -p0`) are not allowed in our series.

## Creating or refreshing a patch

```sh
editor-build/scripts/fetch.sh /tmp/cs        # pristine checkout of the pin
editor-build/scripts/apply.sh /tmp/cs        # upstream's series + ours, all applied
cd /tmp/cs

# New patch, on top of the stack:
quilt new agent-hub/remove-thing.diff
quilt add lib/vscode/src/vs/some/file.ts     # before editing each file
$EDITOR lib/vscode/src/vs/some/file.ts
quilt refresh --no-timestamps
quilt header -e                              # say why, and how to check it

# Refresh an existing one: pop down to it, edit, refresh, push the rest.
quilt pop agent-hub/product-name.diff
quilt edit lib/vscode/src/vs/workbench/browser/client.ts
quilt refresh --no-timestamps
quilt push -a

# Copy back and list it:
cp patches/agent-hub/remove-thing.diff <repo>/editor-build/patches/
echo remove-thing.diff >> <repo>/editor-build/patches/series
```

Upstream's patches carry no timestamps; use `quilt refresh --no-timestamps` to
match. Then bump `revision` in `upstream.json` and run
`node editor-build/scripts/editor-build.mjs validate`.

## Bumping upstream

Change `tag` and `commit` (`git ls-remote https://github.com/coder/code-server
refs/tags/v<x>^{}` gives the commit), run `apply.sh` against a fresh fetch, and
fix any patch that no longer applies (`quilt push -f`, resolve, `quilt
refresh`). Re-read upstream's `.github/workflows/release.yaml` at the new tag
and carry over changes to runners, toolchain or Windows shims into
`.github/workflows/editor-build.yml`.

## The build workflow

`.github/workflows/editor-build.yml` runs on GitHub (the mirror) by hand, and on
pushes to `main` that change `upstream.json` or `patches/`:

1. **prepare**: validates the pin and series, verifies the tag, and fails if
   `s3://<bucket>/code-server/<version>/` already holds objects.
2. **linux** (`ubuntu-22.04`, amd64 and cross-compiled arm64), **macos**
   (`macos-15-intel`, `macos-latest`), **windows** (`windows-2022`): the same
   runners and build steps as upstream's release workflow at the pinned tag,
   then `package.sh` writes the tarball, its `.sha256` and a record.
3. **publish**: once every target built, checks the checksums, writes
   `manifest.json`, uploads tarballs, checksums and `SHA256SUMS`, then the
   manifest last. Every upload is a conditional PUT (`If-None-Match: *`), so an
   existing object is never replaced. The job summary has the table and the
   TypeScript for `electron/code-server-release.ts`.

Artifacts: `code-server-<version>-<target>.tar.gz` for `macos-arm64`,
`macos-amd64`, `linux-arm64`, `linux-amd64` and `windows-amd64`. Each unpacks to
one top directory holding upstream's release layout (`lib/node` or
`lib/node.exe`, `lib/vscode`, `out/`, `bin/`), upstream's `LICENSE` and
`ThirdPartyNotices.txt` unchanged, and `NOTICE-AGENT-HUB` naming the upstream
tag and commit and our patches.

Bucket and region come from the `AGENT_HUB_RELEASE_BUCKET` and
`AGENT_HUB_RELEASE_REGION` repository variables, defaulting to the desktop
release bucket. Credentials are the same OIDC role as `release-prod.yml`
(`AWS_DEPLOY_ROLE_ARN`), which needs `s3:ListBucket` and `s3:PutObject` on the
`code-server/` prefix.

To point the app at a published build:

```sh
node editor-build/scripts/editor-build.mjs release-ts manifest.json
```

prints `CODE_SERVER_VERSION` and `CODE_SERVER_ASSETS` to paste into
`electron/code-server-release.ts`.

## macOS signing

The tarballs are not Developer ID signed or notarized. The bundled `node` is
Node's official binary and keeps its own signature; native modules built on
the runner get the linker's ad hoc signature, which is what Apple Silicon
requires to run arm64 code. Notarization is not needed: Gatekeeper only checks
files carrying the quarantine attribute, and the desktop app downloads the
tarball itself (verifying its SHA-256) and clears quarantine on the extracted
tree. If the tarball is ever handed to users to download in a browser, that
changes and it would need signing and notarizing.

## Finalize check

The `editor-build` job in `.agent-hub/ci.yaml` runs `scripts/ci-apply-check.sh`.
When a change touches `editor-build/`, it fetches the pin (cached under
`/finalize-cache/editor-build/`), applies both series with `git apply`, and
fails on any reject. It does not build. Otherwise it prints that it skipped.
Set `EDITOR_BUILD_CHECK_ALL=1` to force it.
