# Editor layout initialization (ah3)

The desktop app defaults a new editor workspace's primary sidebar to closed and
its panel tabs to Terminal, Problems and Agent Hub CI. Output, Debug Console and
Ports remain available through the panel context menu and editor commands.
Search, SCM, Extensions and sidebar shortcuts retain their normal behavior.
Supported chrome defaults remain in `code-server-defaults.ts`.

This is a versioned, app-owned initializer, not an editor patch or a setting
masquerading as storage. `editor-layout.ts` coordinates hosted views;
`editor-layout-page.cjs` is a self-contained IndexedDB adapter executed by
Electron in a bootstrap document. It is explicitly gated to `4.146.0-ah3`.
An editor bump must reverify the schema and update the adapter before defaults
are enabled for that build. No workbench prototypes, core logic or CSS change.

## Verified storage contract

The published ah3 web workbench uses **browser IndexedDB**, not the server's
SQLite extension-state files. Its databases use version 1, object store
`ItemTable`, string keys and string values:

| State                | Scope                    | Database / key                                                                                                                            |
| -------------------- | ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Panel pin/order list | Profile                  | `vscode-web-state-db-global` for the default profile, `vscode-web-state-db-global-<profile-id>` otherwise; `workbench.panel.pinnedPanels` |
| Sidebar visibility   | Workspace                | `vscode-web-state-db-<workspace-id>-<path-hash>`; `workbench.sideBar.hidden` (`true` / `false`)                                           |
| Ownership marker     | Each applicable database | `agentHub.layout.owner.v1` = hashed Hub/folder or Hub/session identity; `ambiguous` after reuse                                           |
| Initializer marker   | Each applicable database | `agentHub.layout.v1` = `1`                                                                                                                |

The panel list contains `{id, pinned, visible, order?}` objects. The CI container
is `workbench.view.extension.agentHubCI`; the view/action identity remains
`agentHub.checks`. `__$__targetStorageMarker` records panel pins as USER (`0`)
and sidebar/initializer/ownership state as MACHINE (`1`). Existing target entries remain.
Application-shared storage, panel placeholders, per-view visibility and all
unrelated records remain untouched.

Workspace identity is ah3's hash of the encoded `vscode-remote://<host>/<path>`
URI. The database suffix hashes the URL pathname without its trailing slash.
The adapter mirrors that verified algorithm, including reserved-character
encoding and drive-letter normalization. Unrecognized workspace URLs or database
schemas produce a diagnostic and are not initialized.

Public extension APIs do not expose layout storage or panel pin preferences.
Commands can open/close views but cannot distinguish a new layout from an
explicit saved choice. They remain the restoration path; startup initialization
uses the verified storage contract instead of repeatedly running toggle commands.

## Ordering and concurrency

The normal session registry still starts/authenticates code-server and writes a
private per-session workspace file. Before `workbench.loadEditor`, the editor's
WebContents loads same-origin `/healthz`, which runs no editor scripts. Only
there does the adapter initialize storage, before ah3 reads it into its caches.
Initialization completes before the real editor document loads.

One coordinator in Electron main serializes bootstraps and tracks origin leases
until each hosted view is disposed. Only the first view for an origin may seed
profile state. Other hosted sessions may initialize their own new workspace
state, but never modify a profile already used by a live editor. Failed starts
also hold a lease, so a later view cannot mistake a fallback editor for an idle
profile. View disposal cancels pending startup and clears its sampler/leases.

Only records with a matching `agentHub.layout.owner.v1` are checkpointed. The
adapter claims a database only when its layout keys and ownership marker are
absent, atomically with initialization. An existing initializer version does
not prove ownership. Foreign or legacy unowned layout records remain untouched
and are excluded from both initial and periodic/final checkpoints. On foreign
reuse, a recognized ownership marker becomes `ambiguous`: returning to the old
identity cannot adopt changes made by the intervening editor. Only app-owned
ownership metadata can be revoked while a sibling is live; live editor layout
keys are never rewritten. A fresh origin can restore the identity's retained
checkpoint. Unknown/corrupt ownership metadata is left unchanged.

The coordinator reads selected layout records every two seconds while an editor
is open. This is read-only access to live editor storage; the editor controls its
own flush timing. Only changed records are checkpointed, with serialized atomic
file replacement, into private `<userData>/editor-layout.json` (schema version 1).
Profile records are grouped by Hub and folder, and workspace records by Hub and
session, using hashed keys. This bridges the runtime's changing loopback ports
and random workspace filenames without copying unrelated editor state.

After the unsaved-files guard accepts a close, the hosted view hides the editor,
waits for any startup/read in flight, then navigates to `/healthz`. The workbench
unloads and queues its final writes; a subsequent IndexedDB transaction reads
them before the server stops and the view is disposed. Main-window close does
this for every hosted view and prevents another open during that final stage.
Application quit and update restart explicitly await this same preparation
after their accepted guards and before stopping code-server. Preparation is
shared across repeated quit requests and later window-close events. The server
shutdown timeout starts after layout preparation, so it cannot cut off a flush.
Canceling the guard never unloads the editor. A crash can retain only the latest
checkpoint, subject to the editor's own flush interval.

## Migration, preservation and recovery

Only absent layout keys are defaulted. A version marker prevents later opens
from reapplying defaults. Existing `false` sidebar state, empty/custom pin lists,
orders, restored tabs and unknown extension container IDs are preserved.

An untouched ah3 workspace itself writes `sideBar.hidden=false` and the standard
pin list. Those bytes can also represent explicit user choices. There is no
provenance flag to distinguish them, so migration **preserves these ambiguous
existing records**, including records that look exactly like upstream defaults.
An existing profile/workspace with no saved layout keys receives the defaults.

Proven current-identity records take precedence over a checkpoint. Unowned or
foreign current-origin records are preserved but never imported. Unknown versions,
malformed values and invalid target maps are not overwritten by initialization.
Unreadable/unknown checkpoint files are not replaced. Diagnostics are logged with
`[editor-layout]`, including recovery instructions. Close Code views, repair the
reported data, and restart Agent Hub to retry. A failed checkpoint write retains
the previous file and reports the failure; it does not prevent opening the editor.

## Remaining identity conflict

This implementation is **Partial** for card
`cfbd2992-2261-49c1-a510-766ab8d719a7`. Follow-up
`92657ad0-cfc0-40f9-8de8-521e80f50892` owns named-profile persistence across origin
changes. In ah3, profile definitions and selection associations live separately
in origin-bound localStorage (`userDataProfiles`, `profileAssociations`). Saving
pins for each named profile database does not restore which profile is selected
on a new origin. This initializer does not copy that unrelated metadata or guess
associations for legacy origin-bound state. Full named-profile restart behavior
requires the follow-up's explicit persistence contract and verification.

## Accounts exception

Accounts is intentionally **not restorable** in the pinned editor build.
`no-accounts-entry.diff` removes its icon and visibility toggle under the locked
build architecture. Authentication services and account commands are unchanged.
This exception is separate from the user-restorable sidebar, panel tabs and
supported chrome defaults. CI identity and actions are unchanged.

## Validation

`editor-layout.test.ts` runs the adapter against an in-memory IndexedDB and tests
scope, initialization, migration, corruption, preservation, concurrent bootstraps,
checkpoint restart and cancellation. Hosted lifecycle tests verify that accepted
closes flush before teardown and canceled closes never unload the editor.

For the actual published Linux x64 build, run from the repo root:

```sh
npm run build:vscode-extension
node --import tsx electron/test/verify-editor-layout.mjs /path/to/code-server-4.146.0-ah3-linux-amd64.tar.gz
```

The opt-in verifier checks the archive SHA-256, extracts an isolated build, starts
the real runtime and bundled extension, and drives Chromium. It retains reports
and screenshots in the temporary directory it prints. It starts no agent CLI.
See `electron/test/fixtures/code-server-chrome-verification.md` for results.
