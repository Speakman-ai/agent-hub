# Editor layout initialization (ah3)

The desktop app defaults a new editor workspace's primary sidebar to closed, its
panel to open (on its default container, the Terminal) and its panel tabs to
Terminal, Problems and Agent Hub CI. Output, Debug Console and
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
| Panel visibility     | Workspace                | Same workspace database; `workbench.panel.hidden` (`true` / `false`). Defaulted only when there is no saved checkpoint for the workspace  |
| Extension disables   | Profile                  | Same profile database; `extensionsIdentifiers/disabled` = JSON `[{id, uuid?}]`, removed by ah3 when empty                                 |
| Ownership marker     | Each applicable database | `agentHub.layout.owner.v1` = hashed Hub/folder or Hub/session identity; `ambiguous` after reuse                                           |
| Initializer marker   | Each applicable database | `agentHub.layout.v1` = `1`                                                                                                                |
| Named profile list   | Origin localStorage      | `userDataProfiles`: JSON `[{name, location, icon?, useDefaultFlags?}]`; profile id = last segment of `location.path`                      |
| Profile selection    | Origin localStorage      | `profileAssociations`: `{workspaces: {<workspace URI>: <profile id>}, emptyWindows}`; Default is `__default__profile__`                   |
| Profiles owner       | Origin localStorage      | `agentHub.profiles.owner.v1` = hashed Hub/folder identity; `ambiguous` after reuse                                                        |

The panel list contains `{id, pinned, visible, order?}` objects. The CI container
is `workbench.view.extension.agentHubCI`; the view/action identity remains
`agentHub.checks`. `__$__targetStorageMarker` records panel pins as USER (`0`)
and sidebar/initializer/ownership state and extension disables as MACHINE (`1`). Existing target entries remain.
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
file replacement, into private `<userData>/editor-layout.json` (schema version 2).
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

## Named profiles

ah3's `BrowserUserDataProfilesService` keeps the profile list and the
workspace-to-profile map in the **origin's localStorage**, while each profile's
settings, keybindings, snippets and `extensions.json` live on the server under
`<code-server>/user-data/User/profiles/<id>`. A profile `location` is
`vscode-remote:` with no authority, and its id is a random hash fixed at
creation, so both survive a new origin. Only two things are origin-bound: the
list itself, and the association key, which is the workspace URI containing the
loopback port and the per-session workspace filename.

Identity and schema:

- The profile list belongs to the Hub/folder identity, like profile pins, since
  one code-server (one origin) serves one folder.
- The selection belongs to the Hub/session identity, like sidebar visibility,
  keyed by the stable identity instead of the changing workspace URI.
- Pins are stored per profile id (`global-<id>`), so each profile restores its
  own list; one profile's pins are never written into another's database.

The checkpoint is `editor-layout.json` **schema version 2**: `profiles` and
`workspaces` as before, plus `definitions` (raw `userDataProfiles` per Hub/folder
key) and `selections` (profile id per Hub/session key). A version 1 file is read
as version 2 with no saved profiles and rewritten on the next change.

Bootstrap, in the same `/healthz` step and the same coordinator queue as layout:

1. Origin localStorage with no owner, profile list or associations is claimed
   (owner marker written) when this view holds the origin alone.
2. On a claimed or owned origin, an absent profile list is set from the
   checkpoint, and an absent association for this workspace URI is set to the
   saved selection if that profile (or Default) is in the list. Existing records
   on an owned origin win over the checkpoint, as with layout.
3. Every listed profile's pin database is created and claimed before the editor
   loads, so pins restore before first use.

While the editor runs, the read-only sampler checkpoints the list and this
workspace's association. A missing association is never saved as a choice:
another tab's cached write can drop it. ah3 writes `__default__profile__`
explicitly when the user picks Default, so that switch is still recorded.
Switching profiles happens in place, after which ah3 asks to reload. The
editor creates a profile's pin database on first use. The coordinator records
which databases existed when an origin's lease began (its first bootstrap) and
keeps that record until the last view on the origin is disposed. A database
created later was made by an editor of the identity holding the lease, whichever
of its views is still open. The sampler claims such a database when the
origin's profile list, which defines the profile, is owned by this identity.
That proof does not depend on how many views are open, so siblings preparing
close together (application quit) still claim and checkpoint it. Reads run in
the coordinator queue so they never interleave with a sibling's bootstrap.
Another identity opening on the origin marks the list `ambiguous`, after which
nothing is claimed. The claim writes only the app-owned
ownership key; the editor's own records are left as written. Associations that
are not a plain object of string maps (for example `[]`) count as corrupt. The final checkpoint runs in the existing accepted-close/quit/update
ordering.

Concurrency: a hosted session that opens on an origin another live editor is
using still restores its selection. The live editor caches the profile list and
associations and writes its cached copy back on its next profile change, which
would drop an entry written behind it. ah3 keeps same-origin tabs consistent
with a `userDataProfiles.changes` BroadcastChannel; a message on it makes every
live editor drop that cache and re-read storage. The bootstrap therefore adds
only this workspace's association to the current stored map, posts an empty
change (`{added: [], removed: [], updated: []}`, which no handler treats as a
change to its current profile), and confirms the entry is still stored, retrying
up to three times. The live editor's own records are never rewritten. If the
entry keeps disappearing, the session opens on Default with a diagnostic. Its
fallback Default is then not checkpointed, even if the association is dropped
and written again, until the user picks a named profile, and the saved profile
returns on the next open.

Migration and recovery: a profile list or association on an origin without our
owner marker (written before this persistence existed, or by another folder on
a reused port) is legacy. Its owner cannot be proven, so it is left untouched
and not checkpointed, and the log says so. A foreign hashed owner becomes
`ambiguous`. A list or association that fails validation is left as is: unknown
fields, a location that is not an authority-less `vscode-remote:` profile path,
duplicate ids, or bad JSON. Such data is not checkpointed and the diagnostic
gives the repair path. Profile files on disk are never deleted or rewritten by
the app. Opening on a fresh origin (close Code views, restart Agent Hub) applies
the saved profiles again.

## Profiles created while the editor runs

A profile created in a running editor has no bootstrap before its first use,
and ah3 writes the standard all-pinned list into its database on first use.
Those bytes have no provenance, so once the editor has opened the database the
layout is treated like any other existing record and left alone. Defaults
therefore go in **before** the editor first opens the database, and only when
that is provable:

- An empty profile (Profiles editor, no Copy from) gets no database at
  creation; ah3 creates it when the profile is first used. A copy gets its
  database from ah3 at creation, filled with the copied UI state.
- When the adapter's own `indexedDB.open` creates a named profile's database,
  its `onupgradeneeded` writes the layout in the same versionchange
  transaction: this identity's checkpoint for that profile, or the default pin
  list, plus the initializer marker, ownership and storage targets. IndexedDB
  runs that transaction alone, so no editor connection can read or write the
  database before it commits. If the editor's open created the database first,
  the upgrade never fires on our side and nothing is seeded; the existing claim
  (ownership metadata only) applies.
- The profile must be in a profile list this identity owns. Legacy, foreign or
  ambiguous lists seed nothing and create no databases.
- Transient preview profiles are not in the stored list and are not seeded.
  When one is saved, its database already exists, so it is left as written.

Triggers, all of the same read-only-or-seed `read` operation in the editor
document (`editorLayoutPage`):

1. ah3 announces a created profile on the `userDataProfiles.changes`
   BroadcastChannel. Every channel of that name in the origin receives it,
   including one in the editor's own document, so the sampler's first read
   installs one listener per document (`Symbol.for('agentHub.layout.profileSeeder')`)
   that reruns the read with the latest input when `added` is non-empty. This
   seeds the database right after creation, before the user can switch to it.
   The listener posts nothing and touches no workbench object.
2. The two-second sampler, which also passes this identity's checkpoint so a
   profile known from an earlier origin restores its own pins and disables
   rather than defaults.
3. A sibling bootstrap that is not allowed to write a live profile still seeds
   a listed profile whose database is absent, since no editor holds it.

A copied profile keeps its copied state: either ah3 created its database first
(nothing is seeded), or the listener seeded it first and ah3's copy then writes
the source's keys over the seed (copied values win; the defaults remain only for
keys the source did not have). Choices made after the first use, including
restoring Output, Debug Console or Ports, are checkpointed by the sampler and
restored per profile on a fresh origin. Nothing is reapplied on a switch,
reload or restart, because only a database this adapter creates is seeded.

## The bundled extension in every profile

The Agent Hub extension (CI panel, editor actions, the Agent Hub theme that the
managed Machine setting names) is a **builtin** extension, so it is present in
every profile: Default, existing named profiles and a profile created empty
mid-session. A Default-profile `--install-extension` cannot reach the others:
ah3 lists a user extension only in the profile whose `extensions.json` names
it, and the CLI has no way to install it application scoped.

`code-server-runtime.ts` builds `<editor root>/builtin-extensions/<editor
version>-<extension id>-<version>/` once per app run, before the first server
starts: every entry of the install's `lib/vscode/extensions` is linked
(directories; junctions on Windows) or copied (top-level files), and the
bundled `.vsix` is unpacked next to them by the code-server CLI into throwaway
staging dirs. The dir is published by rename and passed as
`--builtin-extensions-dir`, which ah3 reads instead of its own builtin dir. The
versioned name gives an app or editor update a new dir and a new builtin scan
cache; other versions' dirs are removed, links first so a delete never follows
one into the install. A copy that earlier versions installed into the Default
profile is uninstalled with the CLI. If building fails the editor opens without
the extension, logs `installing the Agent Hub extension failed`, and the next
start retries.

Choices: a profile can **disable** the extension (`Disable` or `Disable
(Workspace)` in the Extensions view). It cannot be uninstalled: ah3 never
offers Uninstall for a builtin. It is always present because it is the Code
mode integration itself (CI and review surfaces, editor actions over the
bridge, the default theme), shipped with the app the way Git ships with the
editor; disabling covers opting out per profile. ah3 keeps a profile's disables
in that profile's origin-bound database, so the adapter checkpoints
`extensionsIdentifiers/disabled` with the profile's pins and restores it on a
fresh origin. An absent key on an owned database is saved as `[]`, so
re-enabling is restored too. Workspace-scoped disables are not checkpointed.

## Accounts exception

Accounts is intentionally **not restorable** in the pinned editor build.
`no-accounts-entry.diff` removes its icon and visibility toggle under the locked
build architecture. Authentication services and account commands are unchanged.
This exception is separate from the user-restorable sidebar, panel tabs and
supported chrome defaults. CI identity and actions are unchanged.

## Validation

`editor-layout.test.ts` runs the adapter against an in-memory IndexedDB and a
per-origin localStorage double. It tests scope, initialization, migration,
corruption, preservation, concurrent bootstraps, checkpoint restart and
cancellation. For named profiles it covers per-workspace selection and per-profile
pins on a fresh origin, mid-session database claims, sibling and dropped
associations, switching back to Default, legacy and corrupt lists, and
checkpoint version 1 upgrade, and per-profile extension disables and re-enables
across fresh origins. For profiles created while the editor runs it covers
defaults seeded before first use (from the sampler, a sibling bootstrap and the
creation broadcast), the checkpoint taking precedence over defaults, a later
restored tab surviving a fresh origin, unowned lists creating nothing, and
copied or editor-created databases (including ah3's own all-pinned list) left
as written. Hosted lifecycle tests verify that accepted
closes flush before teardown and canceled closes never unload the editor.

For the actual published Linux x64 build, run from the repo root:

```sh
npm run build:vscode-extension
node --import tsx electron/test/verify-editor-layout.mjs /path/to/code-server-4.146.0-ah3-linux-amd64.tar.gz
```

The opt-in verifier checks the archive SHA-256, extracts an isolated build, starts
the real runtime and bundled extension, and drives Chromium. It retains reports
and screenshots in the temporary directory it prints. It starts no agent CLI.
It also seeds the old Default-profile install, then checks that it is removed, that
a profile created empty has the Agent Hub CI tab and theme, that Uninstall is
not offered, and that disabling the extension in that profile survives an app
restart while Default keeps it. A profile created empty while the editor runs
must have its seeded database right after creation and exactly Terminal,
Problems and Agent Hub CI on first use; restoring Output there must survive
switching to Default and back and an app restart, while Default keeps its
defaults.
See `electron/test/fixtures/code-server-chrome-verification.md` for results.
