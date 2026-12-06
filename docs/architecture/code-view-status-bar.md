# Desktop session status bar

`StatusBar.tsx` is mounted after App's main flex row in Electron. Its height is
`layout.statusBar` (24px); the workbench slot's existing ResizeObserver reports
the reduced rectangle. Browser and mobile layouts do not mount the bar.

The selected Hub/project/session keys the entire status component. Hub items
remain subscribed in Chat, Code, Board and Wiki, independently of Files:

- Branch and commits ahead come from `GET /api/sessions/:sessionId/worktree-changes`,
  using the existing worktree IO, including desktop-run worktrees. `commitsAhead`
  counts the existing upstream comparison, or default-branch comparison without
  an upstream; null means no comparison could be made. Reads run every five seconds.
- Finalize uses `useFinalizeRun`; on-demand review uses `useOnDemandReview`.
  Ship details reuse `ChecksPanel`, `OnDemandReviewBlock` and the session's Finalize
  controls. The painted popup registers `workbenchOverlay`.
- `codeView.automation({...ref, stop?})` reads the existing desktop runner tracker,
  matching Hub, project and session, even without a loaded editor. The bar polls
  once per second. Stop retains the existing machine cancellation behavior.
- Engine and mode come from the selected session and the existing mode labels.

`shared/codeViewFiles.ts` extends the existing `CodeEditorState` with optional
`focused`, `selectionSize` (UTF-16 units across selections), `indentation`, and
`tabCompletion` fields. Old extension snapshots still support the Files rail.
The extension publishes cursor, document, diagnostics, settings and completion
changes on a 40ms throttle, including during continuous cursor movement, and
retries idle state after reconnection. A snapshot cannot overwrite a newer event.

`useStatusEditor` subscribes without requiring Files to be mounted. Native pane
focus clears editor items for chat/browser. The hosted editor's isolated
`code-view-editor-preload.cjs` also distinguishes a focused Monaco editor under
`.editor-instance` from the terminal/sidebar or a retained active tab. Main
accepts that boolean only from the editor's main frame and combines it with the
extension snapshot. It preserves path and dirty state for Files.
`useStatusInteraction` retains a pressed status control until its click completes,
with a 40ms blur grace period for native-to-page event ordering. No page API,
Hub credentials or arbitrary command execution is exposed by this preload.

`codeView.files({...ref, op: 'statusAction', action})` maps `language`,
`indentation`, `problems`, `toggleTab` and `tabOptions` to allowlisted editor
commands. The trusted-page, Hub, loaded-session and selected-session gates remain
in force. Commands focus the editor before executing. Tab options retain
per-language toggling, provider settings and completion logs.

The editor status bar is hidden by a managed default; explicit user choices
survive restarts. The extension's session, Finalize, completion, automation and
on-demand-review items are no longer shown, while their commands and notification
behavior remain available.

Native manual checks at epic completion: move/select text; focus chat, browser,
terminal and sidebar; use each status action; toggle Tab and its per-language
option; change language/indentation; introduce a diagnostic and fail a check;
open ship details over the editor; stop a poller; switch sessions/Hubs and resize.
Verify the active file remains highlighted, overlays restore native focus, and
restoring editor chrome does not restore duplicate Agent Hub items.
