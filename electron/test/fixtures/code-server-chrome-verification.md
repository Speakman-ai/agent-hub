# ah3 chrome and panel verification

Verified 2026-12-06 against the published Linux x64 `4.146.0-ah3` archive.
Its SHA-256 was checked again before testing:
`6b7b71cb577256d45a9dbdd552d7f36919427ebc5cec1685c34ec6324dce7f1a`.
Build provenance is recorded in `code-server-ah3-verification.md`.

## Running-build checks

Used the actual desktop `createCodeServerRuntime`, its bundled extension VSIX,
three isolated profiles, generated workspace files and authenticated headless
Chromium contexts. No agent CLI was started. A temporary diagnostic extension
read `workspace.getConfiguration().get/inspect` for every machine, application
and enforced default. Screenshots and DOM bounds were inspected. Chromium's
screen was larger than its viewport to test windowed layout, not the web
workbench's inferred fullscreen mode.

| Profile                   | Effective settings and rendered result                                                                                                                                  |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fresh                     | Menu hidden, command center off, layout controls off, activity bar hidden, status bar off. Title/activity/status parts had zero bounds. File tabs remained 35px.        |
| Explicit User settings    | Menu classic, command center/layout controls on, activity bar default, status bar on. Light Modern and custom fonts survived. Title/activity/status parts were visible. |
| Previous Machine settings | The same explicit chrome choices survived startup, with menu visibility migrated into User settings. Solarized Dark survived. Title/activity/status parts were visible. |

The menu setting is **application scoped**. Putting it in Machine settings was
observed to leave the effective value at `compact`; the extension's global
update also wrote to that ineffective machine key. Seeding the absent key in
`User/settings.json`, removing it from Machine, and restarting made `hidden`
effective. The implementation preserves JSONC comments and existing keys; it
never replaces malformed user JSON or treats a read failure as an empty file.
Extension `configurationDefaults` rejects application-scoped keys in this build.

With the managed defaults active, `View: Toggle Menu Bar` restored the actual
upstream menu and a 30px title area. All eight top-level entries were present:
File, Edit, Selection, View, Go, Run, Terminal and Help. The native menu invokes
that same allowlisted command, so commands contributed by extensions or only
present in contextual menus are reachable through the upstream menu instead of
being approximated by a static list. The menu can be hidden again with the same
action. Unit tests cover macOS command routing and Windows/Linux native entry
availability, including the disabled entry outside Code.

Opening the bottom panel showed **Agent Hub CI** alongside the built-in tabs.
The view keeps `agentHub.checks` as its ID, so focus commands, review findings,
failed-job logs and context actions keep their existing targets. Existing
review-thread and CI-diagnostic tests exercise those actions.

## Layout initializer verification (2026-12-06)

Follow-up `cfbd2992-2261-49c1-a510-766ab8d719a7` adds the approved app-owned
initializer. The archive SHA-256 above was checked again; verification extracted
it into an isolated directory and used the real desktop runtime, bundled Agent
Hub extension and Chromium. The workbench bundle SHA-256 was
`2b73dd6287bd0c0c49b0f9298472b24d72207cce505ea23ebbc9e06a2ac184a3`.
The reproducible verifier is `electron/test/verify-editor-layout.mjs`; it starts
code-server and Chromium, never an agent CLI.

Observed ah3 state: browser IndexedDB version 1, `ItemTable`, string values.
Panel pins are PROFILE state (`workbench.panel.pinnedPanels`), in
`vscode-web-state-db-global` for the default profile. Sidebar visibility is
WORKSPACE state (`workbench.sideBar.hidden`) in the workspace/path-hashed database.
No server SQLite database is edited. Source paths checked against the published
bundle were `services/storage/browser/storageService.ts`, `browser/layout.ts`,
`browser/parts/paneCompositeBar.ts`, `browser/parts/panel/panelPart.ts`,
`platform/workspaces/common/workspaceIdentifier.ts` and `base/common/hash.ts`.

| Scenario                                         | Observed result                                                                                                                    |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| Fresh default profile/workspace                  | Sidebar width 0; panel labels exactly Terminal, Problems, Agent Hub CI.                                                            |
| Existing records with layout keys absent         | Defaults applied; unrelated records retained.                                                                                      |
| Explicit visible sidebar and custom pins/order   | Sidebar visible; custom Output / Terminal ordering and hidden Problems / CI retained.                                              |
| Search / SCM / Extensions shortcuts              | Each opens the sidebar; Ctrl+B closes it and Ctrl+Shift+F reopens Search.                                                          |
| Restore Output, Debug Console and Ports          | Each is selectable in the workbench panel context menu and becomes a tab. Dismiss the menu before measuring the updated tab strip. |
| Two simultaneous hosted workspaces on one server | Profile pin choices shared; the second workspace starts with its own closed sidebar.                                               |
| Close, server restart and new app coordinator    | New origin and new workspace filename; restored sidebar visibility and all three restored tabs persist from the checkpoint.        |

The adapter initializes only in an editor-free same-origin `/healthz` document
before the workbench loads. Live reads are read-only. Accepted close unloads the
workbench and reads its queued final storage writes before disposal/server stop.
Unit regression coverage additionally exercises version markers, current-origin
precedence, separate named-profile databases, invalid records/target maps,
corrupt checkpoint recovery, concurrent bootstraps and canceled/accepted closes.

**Conservative migration:** even an untouched ah3 workspace saves sidebar
`false` and an all-pinned built-in list. Explicit choices can have identical
bytes, so these ambiguous records are preserved. Existing profiles with absent
layout keys receive defaults; no periodic reset is performed.

**Named profiles resolved:** profile definitions and per-workspace selection
are now persisted by the same initializer (see "Named profile verification"
below and `docs/architecture/editor-layout.md`). Legacy origin-bound profile
lists with no Agent Hub owner are still not guessed.

**Accounts decision resolved:** keep `no-accounts-entry.diff`, including removal
of its visibility toggle. The Accounts icon is intentionally not restorable;
restoring the activity bar can restore Manage. Authentication services/account
commands are unchanged by this implementation. This is separate from restorable
sidebar, panel and supported chrome defaults. `agentHub.checks` and all existing
CI actions remain unchanged. No editor-core or CSS patch was added.

## Regression and desktop checks

Before implementation, the new defaults/migration and CI-location assertions
failed (six failures across the defaults and extension tests). Tests now cover
fresh/existing defaults, explicit user and machine choices, application-default
migration and restart, JSONC preservation, CI contribution/action continuity,
and the native entry that restores the full upstream menu.

Manual testing at epic completion: in packaged macOS, Windows and Linux, count
one title/menu/status area; exercise Toggle Editor Menu, native menu commands,
rail Search/SCM/Extensions and shortcuts; restore chrome, restart, and confirm
choices persist. Check CI findings and logs from the panel. Also check restored panel tabs and sidebar choices across hosted session switching,
eviction, accepted/canceled unsaved-file prompts and app restart.

## Review regression verification (2026-12-06)

Reran the published-archive verifier after adding per-database ownership proof;
all scenarios above passed. Artifacts from this run are at
`/tmp/ah-layout-verification-5jZpOs` in the implementation environment.

Regression tests reproduce sequential A/B/A identity reuse of one origin across
new app coordinators. Foreign and legacy unowned records do not enter another
identity's checkpoint; an ownership marker becomes ambiguous after foreign reuse
so the original owner cannot later adopt the intervening editor's changes.
User layout records remain untouched. Fresh owned records still restore normally.

Application quit and update restart tests hold layout preparation pending and
verify that neither server shutdown nor installation begins until it finishes.
Cancelled update restarts do not prepare layouts. Hosted preparation covers all
loaded sessions, acknowledges their later window close, and runs once even for
repeated quit requests. These are automated lifecycle checks; packaged native
quit/update prompts and restart remain manual desktop checks.

## Named profile verification (2026-12-06)

Ran `electron/test/verify-editor-layout.mjs` against the published Linux x64
`4.146.0-ah3` archive (SHA-256 checked as above) with the real runtime, bundled
extension and Chromium; no agent CLI. All earlier scenarios passed again, then:

- Created **Alpha** and **Beta** through the Profiles editor. Observed storage:
  `userDataProfiles` entries `{location: {$mid: 1, external, path, scheme:
"vscode-remote"}, name}` with no authority, paths
  `<user-data>/User/profiles/<id>`, ids such as `-6bda28d8`;
  `profileAssociations.workspaces` keyed by
  `vscode-remote://127.0.0.1:<port>/<workspace file>`, Default written as
  `__default__profile__`. Switching creates `vscode-web-state-db-global-<id>` on
  first use.
- ah3 switches profiles in place and then asks to reload ("The current workspace
  has been removed from the current profile"); the stock build without the
  initializer shows the same dialog. The verifier accepts it as a user would.
  Profile settings files are read through the remote file system on load.
- Alpha: `workbench.colorCustomizations` editor background `#123456`, Output
  pinned, Ports unpinned. Beta: no customization, Ports pinned, Output unpinned.
  Workspace one selected Beta and workspace two (another session on the same
  folder and origin) selected Alpha, each with its own pins and settings.
- Reload kept Beta. After a code-server restart (new origins and workspace
  filenames, same coordinator) and after an app restart (new coordinator reading
  the checkpoint), workspace one reopened on Beta and workspace two on Alpha,
  with identical panel tabs, the right editor background and unchanged
  `extensions.json` in both profile folders.
- Two sessions reopened together on one fresh origin, after a code-server
  restart and again after an app restart: the first restored Beta (then Alpha)
  and the sibling, bootstrapped under the live editor, restored Alpha. The live
  editor then switched profiles and reloaded; the sibling's association was
  still stored. No fallback diagnostic was logged. Reopened alone, the second
  workspace restored Alpha. The checkpoint was written as schema version 2.

Observed separately: a profile created with empty contents had no Agent Hub
CI tab and showed a stock light theme, because the runtime installed the
bundled extension into the Default profile only. The extension is now built in
(`--builtin-extensions-dir`, see `docs/architecture/editor-layout.md`).

## Bundled extension in named profiles

Verified 2026-12-06 with `verify-editor-layout.mjs` against the same archive
(SHA-256 checked), after seeding the old Default-profile install with the
code-server CLI:

- The first start removed the Default-profile copy; Default showed the Agent
  Hub CI tab and the Agent Hub theme (`--vscode-editor-background` `#030712`).
- A profile created in the Profiles editor with empty contents had no
  `extensions.json` entry for the extension, yet showed the tabs Problems,
  Output, Debug Console, Terminal, Ports and Agent Hub CI and the Agent Hub
  theme.
- The extension's context menu offered Disable and Disable (Workspace);
  Uninstall and Install Specific Version were listed but disabled.
- After Disable in that profile, an app restart (new origin, new coordinator)
  reopened the workspace on that profile without the CI tab; a Default
  workspace on the same folder still had the CI tab and theme.
- The existing named-profile checks (Alpha and Beta) passed unchanged.

## Panel defaults in profiles created while the editor runs

Before this change, a profile created empty in the Profiles editor showed
Problems, Output, Debug Console, Terminal, Ports and Agent Hub CI: ah3 creates
the profile's database on first use and writes its all-pinned list, and the
initializer only ran at startup. Observed in the ah3 bundle
(`storageService.ts`, `paneCompositeBar.ts`, `userDataProfile.ts`): profile
storage is `vscode-web-state-db-global-<id>`; an empty profile gets no database
at creation; a copy (`createFromProfile`) writes the copied UI state into it at
creation; ah3 posts `{added, removed, updated}` on `userDataProfiles.changes`
when a profile is created.

Verified 2026-12-06 with `verify-editor-layout.mjs` against the same archive
(SHA-256 checked), real runtime, bundled extension and Chromium; no agent CLI:

- Right after **Delta** was created empty in the Profiles editor, before any
  switch, its database already held the marker and the Agent Hub pin list
  (Terminal, Problems, Agent Hub CI pinned; Output, Debug Console, Ports
  unpinned).
- Switched to Delta: tabs exactly Terminal, Problems, Agent Hub CI.
- Restored Output in Delta, switched to Default: Default's stored pins still had
  Output unpinned and Delta's had it pinned. The strip showed Output until
  another panel was opened, because restoring a tab opens it and the workbench
  always shows the active panel's tab (workspace state, pinned or not); with
  Problems active, Default showed exactly the three defaults.
- Switched back to Delta: Output present with the three defaults.
- App restart (new code-server origin, new coordinator reading the checkpoint):
  the workspace reopened on Delta with Output still restored.
- Every earlier scenario, including the Gamma empty profile (now asserted to be
  exactly the three defaults) and its per-profile extension disable, passed.
  Artifacts: `/tmp/ah-layout-verification-XyeMNC` in the implementation
  environment.

Copied profiles and databases ah3 created before the adapter saw the profile
(including ah3's own all-pinned list) are left as written; this is covered by
`editor-layout.test.ts`, since the Profiles editor's copy flow is not driven by
the verifier.
