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

## Concrete limitations of the pinned build

These are implementation gaps, tracked in the same epic by
`cfbd2992-2261-49c1-a510-766ab8d719a7` (blocked by the originating card
`534001f0-dcde-4ef0-b2d5-479a9b4c0f0d`). The originating card is Partial.

- The primary sidebar still opens on an uncustomized workspace. There is no
  registered `workbench.sideBar.defaultVisibility`. In the published workbench
  bundle, `SIDEBAR_HIDDEN.defaultValue` depends on workspace type and secondary
  sidebar maximization; visibility is saved layout state. Search, SCM,
  Extensions and normal sidebar shortcuts are unchanged.
- Output, Debug Console and Ports remain visible next to Problems, Terminal
  and Agent Hub CI. Panel pinning uses the storage key
  `workbench.panel.pinnedPanels`, not a configuration setting. The published
  settings cover panel location, labels and maximization, not initial pinned
  tabs. No SQLite state is edited and no unsupported setting is emitted.
- Accounts is already absent because `no-accounts-entry.diff` unconditionally
  removes the entry and its visibility toggle. Restoring Accounts conflicts
  with that existing build decision. Restoring the activity bar restores
  Manage, but cannot restore Accounts.

A supported implementation or an explicit spec/build-policy decision is needed
for those defaults and restoration promises. No behavior was added to the
CSS-only patch.

## Regression and desktop checks

Before implementation, the new defaults/migration and CI-location assertions
failed (six failures across the defaults and extension tests). Tests now cover
fresh/existing defaults, explicit user and machine choices, application-default
migration and restart, JSONC preservation, CI contribution/action continuity,
and the native entry that restores the full upstream menu.

Manual testing at epic completion: in packaged macOS, Windows and Linux, count
one title/menu/status area; exercise Toggle Editor Menu, native menu commands,
rail Search/SCM/Extensions and shortcuts; restore chrome, restart, and confirm
choices persist. Check CI findings and logs from the panel. The duplicate
Explorer and extra panel tabs remain the implementation follow-up above, not a
manual-testing follow-up.
