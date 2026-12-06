# Our code-server build

Code mode in the desktop app runs code-server (Coder, MIT). We build it
ourselves: the upstream release pinned in `upstream.json`, upstream's own patch
series, then the small Agent Hub series in `patches/`. Our patches remove or
rename things configuration cannot reach, plus one style-only patch that gives
the workbench Agent Hub's shapes (see [The style patch](#the-style-patch)).
Features go in the bundled Agent Hub extension, so a version bump stays a
re-apply.

```
upstream.json        upstream repository, tag, commit SHA, our build revision
editor-layout.json   editor heights fixed in VS Code's TypeScript that Agent Hub's bars match
patches/series       our quilt series, applied after upstream's
patches/*.diff       our patches
scripts/             fetch, apply, package, publish, manifest (run locally on Linux or macOS)
scripts/removed.mjs  what the patches remove, the checks that keep it removed, and the style patch's checks
```

## The patches

In series order. Each has a header saying what it changes, why, and how to see
it; `validate` refuses a patch without one, or one that touches more than four
files. "Upstream neighbour" is the code-server patch that already changes the
same spot: when ours stops applying after a bump, read that one's new version
first.

| Patch                       | Removes                                                                                                                                                                                                                                        | Files                                                                                                                      | Upstream neighbour                                          | When it stops applying                                                                                                                                                                                                                                                                          |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `product-name.diff`         | code-server as the product name: "Sign out of code-server" in the application menu, the name in the insecure-context warning, nameShort/nameLong in product.json                                                                               | `ci/build/build-vscode.sh`, `workbench/browser/client.ts`                                                                  | `logout.diff`, `integration.diff`, `app-name.diff`          | Re-point the two messages at `productService.nameShort` and the two product.json names at Agent Hub. Leave `applicationName`, `dataFolderName` and the win32/darwin/linux ids alone: they name storage paths and registered ids.                                                                |
| `about-dialog.diff`         | "code-server: v4.x" in Help > About; the dialog reads "Agent Hub: <build>" and credits code-server and VS Code on the next line                                                                                                                | `build-vscode.sh`, `base/common/product.ts`, `server/node/webClientServer.ts`, `workbench/browser/parts/dialogs/dialog.ts` | `integration.diff` (adds `createBrowserAboutDialogDetails`) | Find where the web About details are built and keep `agentHubBuild` flowing from product.json through `webClientServer.ts` next to `codeServerVersion`.                                                                                                                                         |
| `no-builtin-ai.diff`        | Every built-in chat and Copilot entry point: setup commands ("Chat: Use AI Features with Copilot for free..."), sign-in title bar entry, setup agents, chat view, walkthrough steps, status entries; `chat.disableAIFeatures` defaults to true | `services/chat/common/chatEntitlementService.ts`, `contrib/chat/browser/chat.shared.contribution.ts`                       | `copilot.diff` (builds the extension)                       | Find the early return that hides chat on unsupported web builds (sets `chatSetupHidden`, skips the entitlement context) and make it unconditional on web; keep `setForceHidden` from clearing it. Inline completions are separate (`editor/contrib/inlineCompletions`) and must stay untouched. |
| `no-copilot-extension.diff` | The built-in Copilot Chat extension (`extensions/copilot`) from the build and the server package                                                                                                                                               | `build-vscode.sh`, `lib/vscode/build/gulpfile.reh.ts`                                                                      | `copilot.diff`                                              | Drop whatever build step compiles `extensions/copilot`, filter it out of the reh-web extension list, and keep the ripgrep shim step from failing on its absence.                                                                                                                                |
| `no-web-walkthrough.diff`   | The "Get Started with VS Code for the Web" walkthrough (`SetupWeb`)                                                                                                                                                                            | `welcomeGettingStarted/common/gettingStartedContent.ts`                                                                    | `getting-started.diff`                                      | Delete the `SetupWeb` entry again (`quilt push -f`, remove the block, `quilt refresh`).                                                                                                                                                                                                         |
| `no-accounts-entry.diff`    | The Accounts icon in the activity bar and title bar, and the "Accounts" toggles that bring it back                                                                                                                                             | `workbench/browser/parts/globalCompositeBar.ts`                                                                            | none                                                        | Make `isAccountsActionVisible` return false and drop the "Accounts" toggle actions from both context menus.                                                                                                                                                                                     |

| Patch                  | Adds                                                                                                                                                                                                                     | Files                                                                                             | Upstream neighbour | When it stops applying                                                                                                    |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| `agent-hub-style.diff` | A stylesheet with Agent Hub's shapes: unboxed editor tabs with a 2px active underline, titles at the tab strip's type size, rounded rows, inputs and buttons, VS Code's radius scale, thin scrollbar sliders, focus ring | `workbench/browser/media/agentHubStyle.css` (new), `workbench/browser/style.ts` (one import line) | none               | The CSS file is new and always applies; only the import line can fail. Put it back next to `import './media/style.css';`. |

VS Code paths above are under `lib/vscode/src/vs/` unless shown in full.

### The style patch

A color theme changes colors and fonts only, so the shapes in the approved
Code mode layout (wiki: `code-mode-one-app-layout-approved-reference`) come
from `agent-hub-style.diff`. It is the one patch that adds instead of
removing, and `validate` holds it to its own rules (`STYLE_PATCH` and
`stylePatchProblems` in `scripts/lib.mjs`) on top of the header and
four-file rules every patch follows:

- It adds `agentHubStyle.css`, may change other `.css` files, and changes no
  other file except `style.ts`, which gains exactly the line
  `import './media/agentHubStyle.css';` and loses nothing. No JavaScript, no
  behavior change.
- Colors come only from `--vscode-*` theme variables, so any color theme the
  user picks still works. A hex value, a color function or a color keyword
  fails.
- Lengths appear only as `--ah-*` properties at the top of the stylesheet,
  named like the CSS variables of `shared/designTokens.ts`
  (`designTokenCssVariables`). `server/test/editor-build-style.test.mjs` fails
  when one of them differs from the token or is not a token. The only VS Code
  variables it sets are the `--vscode-cornerRadius-*` sizes, each to an
  `--ah-*` property.
- No `@import`, `url()`, nested blocks or script hooks.

`check-source` checks that the import line and the stylesheet are in the
patched tree; `check-release` checks that a built stylesheet under
`lib/vscode/out` carries `--ah-style-patch` (the workbench bundles its CSS
imports, so its absence means the stylesheet was dropped).

Each override repeats the upstream selector it replaces behind `html` (or
`html .monaco-workbench` when the selector does not start at the workbench),
so it outranks that rule whatever order the bundler emits stylesheets in. A
similar selector with one class fewer loses, so a rule must copy the upstream
selector exactly. `STYLE_OVERRIDES` in `scripts/lib.mjs` lists every upstream
rule overridden, with the file it is in and the values it sets:

- `validate` fails when the stylesheet has no rule for one of them;
- `check-source` fails when one of the selectors is no longer in its file, so
  a bump that renames a selector fails even though the patch still applies;
- `server/test/editor-build-style.test.mjs` loads the stylesheet and then
  those upstream rules in Chromium and checks the computed values against the
  design tokens.

When a bump renames a selector, find the rule's new form in the file named in
the error, update `STYLE_OVERRIDES` and the stylesheet together, and add any
new upstream rule that sets the same property more specifically. The
selectors most likely to move:

- the editor tab chain `.editor-group-container > .title .tabs-container > .tab`
  and its `.tab-border-bottom-container` / `.tab-border-top-container`
  (`browser/parts/editor/media/multieditortabscontrol.css`; VS Code is
  reworking tabs, see `modern-ui-tabs`);
- the panel tab chain `.pane-composite-part > .title > .composite-bar-container
  > .composite-bar > .monaco-action-bar .action-item`and its`.active-item-indicator:before` (`browser/parts/media/paneCompositePart.css`);
- `.monaco-pane-view .pane > .pane-header h3.title`
  (`browser/parts/views/media/paneviewlet.css`);
- the size variable names `--vscode-cornerRadius-*`
  (`platform/theme/common/sizes/baseSizes.ts`).

The stylesheet relies on these theme colors: `tab.activeBorder` and
`tab.unfocusedActiveBorder` (the active tab underline; VS Code draws it only
when the theme sets them), `panelTitle.activeBorder` (the panel tab
underline), `tab.activeForeground` and `tab.inactiveForeground` (label
colors), `scrollbarSlider.*Background` and `focusBorder`. A theme should leave
`tab.activeBorderTop` unset; the stylesheet hides the top border anyway.

What CSS cannot do, so the stylesheet leaves it: heights VS Code computes in
TypeScript. The editor tab strip and the part titles stay 35px (not 36px),
view section headers 22px, list rows at each list's row height, and scrollbar
hit areas at their configured size (only the drawn slider is thinner).

Agent Hub follows the editor instead: every tab strip in the app is
`layout.tabStrip` (35px) in `shared/designTokens.ts`. `editor-layout.json`
records the two upstream constants it matches,
`EditorTabsControl.EDITOR_TAB_HEIGHT.normal` and `PartLayout.TITLE_HEIGHT`.
`check-source` fails when the pinned sources no longer hold those values, so a
bump that changes them fails in `bump` and the Finalize apply check; update the
record and the token together. `server/test/editor-build-layout.test.mjs` fails
when the token and the record differ. Changing the record needs no new
revision: it is not a build input.

### Keeping removed UI removed

`scripts/removed.mjs` holds the checks, and every patch (the style patch
included) is named by at least one of them:

- `check-source <code-server-dir>` runs at the end of `apply.sh`, so in the
  Finalize apply check and in every build job. It checks per-file rules (the
  old code is gone, our code is there) and searches all non-test VS Code
  sources for the removed strings.
- `check-release <release-dir>` runs in the workflow after `pnpm run release`
  and before packaging. It searches the bundles, NLS message files, product.json
  and built-in extension manifests and bundles for the removed strings (source
  maps, licenses, third-party notices and node_modules are skipped), fails if
  `extensions/copilot` shipped, and checks that product.json names Agent Hub and
  carries this build's version (`AGENT_HUB_BUILD`, set by the workflow; set it
  yourself when packaging locally).

Not every removal can be found by a string: the Copilot setup actions are still
compiled but never registered, and "Accounts" and "Sign out of {0}" are used
elsewhere. Those are covered by the source rules.

## The pin

```json
{ "repository": "coder/code-server", "tag": "v4.146.0", "commit": "<40-char sha>", "revision": 1 }
```

The build is `<upstream version>-ah<revision>`, for example `4.146.0-ah1`.
`fetch.sh` refuses to build if the tag no longer resolves to `commit`.

**Any change to `upstream.json` or `patches/` must produce a new build
version**: bump `revision`. A new upstream tag starts again at revision 1 (the
version already differs, and artifact names carry both). Published builds are
immutable. The Finalize `editor-build` job
fails a change that edits the pin or the patches without a new version, and
the workflow refuses to publish into a prefix that already holds objects.

## How the two series chain

`apply.sh` copies our patches into the checkout's `patches/agent-hub/` and
appends `agent-hub/<name>` lines to upstream's `patches/series`. That makes one
quilt stack: upstream's patches first, ours after, and `quilt push`/`pop`/
`refresh` work across both the way upstream works on its own.

It then applies the whole stack with `quilt push -a --fuzz 0` (Linux and macOS
CI), or with `git apply` per series entry (Windows; upstream's Windows build
does the same and `git apply` never fuzzes). `EDITOR_BUILD_APPLY=quilt|git`
picks one; unset, quilt is used when installed. Any reject fails, and the error
lists every `.rej` file.

Tools, checked when each script starts (`scripts/tools.sh`): quilt needs GNU
patch. On macOS that is Homebrew's `gpatch`, which `apply.sh` puts first on
`PATH` as `patch`; BSD patch is refused because it asks questions on a bad hunk.
A missing tool fails in one line with its install command (`brew install quilt
gpatch coreutils` on macOS, `apt-get install quilt patch` on Linux).

Nothing waits for input: quilt, patch and git run with stdin from `/dev/null`,
quilt's pager off, `QUILT_PATCH_OPTS=--batch`, no quiltrc, and a time limit
(GNU `timeout`, `gtimeout` on macOS, else perl's `alarm`). Write `--fuzz 0` as
two words: Homebrew's quilt is built `--without-getopt`, and its compat getopt
drops the `0` from `--fuzz=0`, which leaves `quilt push` looping forever before
it applies anything.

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

```sh
npm run editor-build:bump -- latest            # report only
npm run editor-build:bump -- v4.147.0 --write  # move the pin
```

The bump fetches the release into a scratch directory (removed on every exit),
applies upstream's series and then ours patch by patch, and reports each as
clean, offset (by how many lines), fuzz, or failed (with the rejected files). It
also runs `check-source` on the result and lists security flags from the
release notes and code-server's advisories between the pin and the target.
`--json <file>` writes the report as JSON. With `--write` and every patch clean
or offset, it refreshes the hunk line numbers of offset patches, proves the
refreshed series applies exactly, and writes `upstream.json` with the new tag,
commit and revision 1. Anything else writes nothing and exits 1.

`.github/workflows/editor-build-upstream-check.yml` runs the same report weekly
and keeps one open "Bump code-server to vX" card on the board. Moving the pin
does not change what the desktop app downloads: that happens once the build
workflow publishes and `electron/code-server-release.ts` points at the new
build. The wiki page `code-server-build-patch-series-and-upstream-bumps` has the
full steps, the setup the weekly check needs, and what to check when each
patch fails.

## The build workflow

`.github/workflows/editor-build.yml` runs on GitHub (the mirror) by hand, and on
pushes to `main` that change `upstream.json` or `patches/`:

1. **prepare**: validates the pin and series, verifies the tag, and fails if
   `s3://<bucket>/code-server/<version>/` already holds objects.
2. **linux** (`ubuntu-22.04`, amd64 and cross-compiled arm64), **macos**
   (`macos-15-intel`, `macos-latest`), **windows** (`windows-2022`): the same
   runners and build steps as upstream's release workflow at the pinned tag,
   then `check-release` on the built release, then `package.sh` writes the
   tarball, its `.sha256` and a record. Every step has a `timeout-minutes`
   sized to its normal duration (fetch and apply 10, build 45 to 75), so a hang
   costs minutes; the job limit is only a backstop.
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
`AGENT_HUB_RELEASE_REGION` repository variables. The bucket is the desktop
release bucket, `agent-hub-releases-<ACCOUNT_ID>` in us-east-2, managed by
Terraform in `ops/terraform/release-bucket.tf`. There is no default bucket (the
name embeds the account id): `publish.sh`, `editor-build.mjs manifest` and the
workflow's prefix check stop when the variable is unset. Builds are public
under `code-server/`; the bucket policy allows anonymous `s3:GetObject` there,
as on `v*` and `desktop/*`, and nowhere else.

Credentials are the release upload role (`AWS_DEPLOY_ROLE_ARN`,
`agent-hub-github-actions-deploy`), which has `s3:ListBucket` and
`s3:GetBucketLocation` on the bucket and `s3:PutObject`, `s3:GetObject` and
`s3:AbortMultipartUpload` on its objects, and nothing else. Its trust and
permissions are listed in `docs/deployment/OIDC-SETUP.md`.

Builds published before the move to the current AWS account remain in the
old bucket, `agent-hub-prod-releases`, in the previous account. They were not
copied and this account cannot read them.

## Pointing the desktop app at a build

The last step of every bump, after the workflow has published:

```sh
node editor-build/scripts/editor-build.mjs release-ts manifest.json
```

prints `CODE_SERVER_UPSTREAM_VERSION`, `CODE_SERVER_REVISION` and
`CODE_SERVER_ASSETS` (file name, SHA-256 and size per target, no URLs) to
paste over the same constants in `electron/code-server-release.ts`. Fetch the
manifest from `code-server/<version>/manifest.json` in the release bucket.
`electron/code-server-release.test.ts` fails if the pasted block and what
`release-ts` would print disagree, or a target is missing. Then re-verify the
defaults table (`electron/code-server-defaults.ts`, `DEFAULTS_VERIFIED_ON`).

The app never has the bucket name in source. A packaged build takes the
bucket root from its update feed (`<root>/desktop/stable` in
`app-update.yml`, which the release scripts write from
`AGENT_HUB_RELEASE_BUCKET`) and downloads
`<root>/code-server/<version>/<file>`. A build made without the release
scripts has no feed, and Code mode reports that its editor is not configured.
An unpackaged run (`npm run dev:local`) reads `AGENT_HUB_EDITOR_DOWNLOAD_BASE`
(an https root, or http on localhost, laid out like the bucket), else
`AGENT_HUB_RELEASE_BUCKET` and `AGENT_HUB_RELEASE_REGION`. There is no other
source and no fallback to Coder's release: whatever serves the file, it must
match the pinned SHA-256.

On the first Code mode open after an app update that moves the pin, the app
downloads the new build, and once it has started removes the older version
directories under `<userData>/code-server/` (Coder's stock build included).
The profile (`user-data`, `extensions`, `data`) is shared across versions and
kept: our patches leave `applicationName` and `dataFolderName` alone, so no
storage path moves. Offline on that first open, the download fails, Code mode
says so and the session opens in chat; the old version is not run.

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
fails on any reject, then runs `check-source` on the patched tree. It does not
build. Otherwise it prints that it skipped.
Set `EDITOR_BUILD_CHECK_ALL=1` to force it.
