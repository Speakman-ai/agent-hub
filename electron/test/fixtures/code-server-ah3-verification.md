# ah3 defaults verification

Verified 2026-12-06 on the published Linux x64 standalone build, using its
bundled Node, the desktop runtime and bundled Agent Hub extension, and headless
Chromium. Native macOS/Windows hosted-view upgrade checks remain manual.

Build provenance: workflow `47612720467`, commit
`03110c7bcb102b6a234a4bfe406b29a2a2b734fd`. The published manifest matched
`code-server-ah3-manifest.json` for all five platforms. The Linux archive's
209136314 bytes and SHA-256
`6b7b71cb577256d45a9dbdd552d7f36919427ebc5cec1685c34ec6324dce7f1a`
were checked before extraction. Download addresses come from build configuration;
the fixture deliberately omits them.

## Checks against the running build

An isolated diagnostic extension read `workspace.getConfiguration().inspect(key)`
and `get(key)` for every entry in `DEFAULT_SETTINGS` and `ENFORCED_SETTINGS`.
Every key was registered; the effective values matched the tables. This covered
startup editor, extension walkthroughs, secondary side bar, recommendations,
tips, theme, editor/terminal/debug/Markdown fonts, experimental layout, and the
enforced AI setting. The engine reported VS Code `1.146.0`.

Three separate profiles were opened through the runtime and a `.code-workspace`
file, using its generated auth cookie:

- Fresh profile: Agent Hub Dark rendered the editor background as `rgb(3, 7, 18)`;
  no Welcome tab appeared before opening a TypeScript file.
- User overrides: `Light Modern`, `editor.fontFamily: monospace`, and
  `workbench.startupEditor: welcomePage` remained effective. Welcome appeared
  before opening the file; its editor background was white. Attempts to set
  `chat.disableAIFeatures: false` in both user and folder settings remained
  overridden by the enforced setting.
- Previous machine settings: `Solarized Dark` remained selected after the
  runtime rewrote managed settings.

In all three profiles, the page title contained Agent Hub, the workspace was
trusted, and no Restricted Mode or Coder deployment card appeared. The running
stylesheet exposed `--ah-style-patch: 1`; both a file tab and its enclosing strip
measured 35 CSS pixels. Screenshots and effective-settings reports were inspected.

## Difference found during verification

With the previous defaults table, ah3 enabled
`workbench.experimental.modernUI` by default. A file tab measured 31px inside a
32px strip, and floating panels appeared. The style patch targets the classic
35px layout, so the table now defaults this setting to false. Repeating the
checks above confirmed the 35px layout with all three themes. Explicit user or
machine settings can still enable the experimental layout.

## Automated upgrade coverage

`code-server-runtime.test.ts` seeds both the stock and cached ah2 layouts. It
checks download progress, one download across app restarts, delayed cleanup,
network/checksum/startup failure and Retry, cleanup of locked installs on a later
run, and preservation of user settings, keybindings, global/workspace state,
unsaved buffers and installed extensions. Cleanup excludes symlinks and profile
directories. `code-view-host.test.ts` checks that the hosted view relays progress,
returns a download failure, and succeeds when the page retries without opening
a separate window. No real agent CLI runs in these tests.
