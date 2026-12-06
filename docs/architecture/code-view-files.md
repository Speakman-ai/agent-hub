# Code view Files rail

The desktop Code view adds Files below the existing sessions list in `Sidebar`.
`useCodeView` remains the owner of session selection and remembered views. Chat,
Board, Wiki and browser clients render the existing sidebar without Files.
The vertical split is saved locally and clamped to 20–80%; the outer rail keeps
its existing width and collapse controls.

## Desktop bridge

`window.electronAPI.codeView` exposes these optional methods so a newer web
client can still run in an older desktop app:

- `files({ hubUrl, projectId, sessionId, op, ... })` handles `list` (relative
  `path`), `watch`, `unwatch`, `state`, `newFile`, `newFolder`, `rename`
  (`destination`, in the same parent), `trash` (`confirmed: true`), `reveal`,
  `copyPath`, `copyRelativePath`, and `sidebar` (`view: search|scm|extensions`,
  `visible`). It returns `{ ok: true, entries?, changes?, state? }` or
  `{ ok: false, error }`. Only listed directories are read and watched.
- `onFilesChanged(callback)` invalidates the selected tree's loaded directories.
- `onEditorState(callback)` delivers `{ hubUrl, projectId, sessionId, state }`.
  State contains the worktree-relative active path (or null), dirty flag,
  line, column, language and workspace diagnostic count. `files({ op: 'state',
...ref })` supplies the latest snapshot to a new subscriber. This event is
  reusable by the whole-window status bar.
- `openFile({ ...ref, path, preview })` previews a single click and pins a double
  click or Enter. The extension uses the documented `vscode.open` resource API,
  which also supports binary/custom editors and preserves their saved position.
  Existing chat references without `preview` still select a text line/column.

Both subscriptions return an unsubscribe function. Every event carries the full
Hub/project/session identity. The client remounts the tree on that identity,
ignores foreign events, and discards late reads after unmount. The main-process
controller prunes closed sessions, disposes old watchers on session switches,
and resets on page navigation/window close. Overlay hiding preserves the Files
session so context-menu and confirmation actions can finish while native views
are temporarily hidden.

## Filesystem behavior

Main applies the existing trusted-page/origin and loaded-session gates before
handling Files IPC; the folder comes from the local Code mode session registry.
The controller additionally matches project, Hub origin and selected session.
The renderer never chooses an absolute filesystem root.

All paths use `code-mode-worktree-path.ts`: realpath containment for existing
entries, validated nearest parents for new targets, and exclusion of git
metadata. Outward symlinks are omitted and refused. Create and rename use the
existing inode-anchored helper; creation is exclusive. Rename calls the native
atomic no-replace operation through the bundled Koffi binding: Linux
`renameat2(RENAME_NOREPLACE)`, macOS `renamex_np(RENAME_EXCL)`, or Windows
`MoveFileExW` without replace/copy flags. This preserves both entries even when
another process creates the destination immediately before the move. Native
errors are reported without falling back to an overwriting rename. Koffi and
its platform binary are unpacked alongside the other desktop native modules. After confirmation, trash atomically moves the entry from
its inode-anchored parent into a private sibling directory outside the worktree,
then passes that staged path to Electron's OS trash API. Replacing a worktree
parent with a symlink cannot redirect the OS operation. A staging error leaves
the source alone; there is no cross-volume copy/delete fallback. If OS trash
fails, the item remains staged and the error reports its recovery path. Cleanup
only removes empty staging directories. An internal symlink is trashed as a
link, preserving its target.

Directory reads are one level at a time, folders first. Enumeration and symlink
filtering run inside the anchored helper using its held working directory;
main never reopens a validated directory pathname to enumerate its children.
Watch events only invalidate the tree and never supply filenames to the UI.
A replacement watcher is installed before taking a directory snapshot; the old
watcher remains active until that handoff completes. Rename notifications mark
watchers for replacement instead of immediately closing them. Concurrent
refreshes share the installed watcher, and an unwatch generation prevents late
attachments after session cleanup. Client refreshes include first reads still
in flight, so invalidations during enumeration cannot be lost. Refresh reads
parents before their loaded children. A parent listing retires absent directories
and their descendants, pending reads, expansion state and read errors; virtual
deleted directories remain cached while their parent still lists them. Successful
reads clear only that directory's error, leaving unrelated action/read errors
visible. Git porcelain's NUL
format maps modified, added/renamed, untracked and deleted paths. Deleted tracked
directories can be expanded as virtual ancestors. Each entry's `exists` flag
separates physical presence from git decoration: a live directory with deleted
children keeps its file actions. Missing entries still support copying paths.
Collapsed untracked directory status propagates to lazily listed descendants;
git check-ignore dims ignored entries and excludes them from that propagation. Directory watchers debounce changes for 60 ms; a
650 ms git poll catches status changes from collapsed folders and external
worktree git metadata. Concurrent listings share an in-flight git read. Watchers
reattach after directory replacement and stop on unmount/session disposal.

Menus and dialogs register `workbenchOverlay`, retain keyboard ownership, and
restore tree focus on closing. The draggable split holds the native workbench
while the pointer crosses its bounds.

## Validation

Targeted Vitest coverage includes listing, ignore/status mapping, virtual
entries, containment, outward symlinks, parent-swap races, watcher updates and
replacement/disposal, scoped IPC, preview/pinned opening, live editor state,
keyboard actions, confirmation, tree expansion, saved split limits and stale
responses after switching sessions. No test launches an agent CLI.

## Manual testing

In a packaged desktop build, create, rename and trash files/folders from the rail
and from a terminal. Confirm changes appear within a second, ignored files are
dimmed, and deleted tracked folders expand. Check single-click preview,
double-click/Enter pinning, image tabs, active/dirty reveal, Search/Source
Control/Extensions toggles, keyboard/context-menu focus, and dialog visibility
above native panes. Drag the Sessions/Files split and outer rail, collapse and
restore the rail, restart, and switch quickly between two sessions and other
views. Verify each tree and editor remains attached to the selected session.

Native API references: [Node rename semantics](https://nodejs.org/api/fs.html#fsrenameoldpath-newpath-callback),
[Linux rename flags](https://github.com/torvalds/linux/blob/master/include/uapi/linux/fs.h),
[Apple rename declarations](https://github.com/apple-oss-distributions/xnu/blob/main/bsd/sys/stdio.h),
[Windows MoveFileExW](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-movefileexw).

The desktop status bar extends this same state stream with focus, selection size,
indentation and Tab completion status, without changing Files active-tab state.
See [Desktop session status bar](code-view-status-bar.md) for the fields and
allowlisted status actions.
