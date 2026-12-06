# Code mode in the main window

Code is a session view in the desktop app. The client draws the title bar, sessions and Files rail, normal session chat and whole-window status bar. Electron places the session's workbench over the rectangle reported by the client. Browser and mobile layouts are unchanged.

`electron/code-view-host.ts` owns attachment, the four-session cache, cancellation of pending opens and unsaved-file checks. `electron/code-view-workbench.ts` creates a container with the shell page, editor and debug browser views. `electron/code-mode-workbench.ts` owns browser geometry, native resize targets, pane focus, capture and debugger wiring. The shell still draws loading/errors, Retry, browser toolbar, divider and Problems drawer. It has no native Hub panel column.

`electron/code-mode-sessions.ts` is the shared lifecycle registry, formerly `code-mode-windows.ts`. It retains one code-server per folder, health-check/cookie/load ordering, per-session workspace files and bridge tokens, ship-state and epic followers, and session-scoped browser tools. Switching away detaches views without stopping them. Eviction asks about unsaved files before freeing a place; a refused close prevents a fifth session from starting. Closing the last session on a folder stops that server. Automation does not change the selected view unless the human chooses Open.

The separate Code mode BrowserWindow, `code-mode-panel.ts`, `HubPanelShell` and the general `/panel` client route are removed. A client-only adapter accepts the old URL only when an older desktop supplies its session-bound preload bridge. Design pop-outs and editor-import windows remain. The first successful hosted open still offers editor-settings import once. Editor tab/link commands retain their protocol vocabulary, but target the normal session chat, card, epic, board or wiki. `shared/utils/editorNavigation.ts` contains their shared types; it builds no panel URLs. `chatColumn.tsx` retains file-reference and Hub-link click handling.

## Compatibility

A new Hub client on an older desktop app without `codeView` keeps the **Open in Code mode** action and calls `openCodeMode`. That older desktop still opens its own window and loads `/panel/<project>/session/<session>` from the Hub. `LegacyCodeModePage` recognizes that URL only when `electronAPI.codeMode` is present and `codeView` is absent. It resolves the session before mounting the normal app, restores the requested session even when the session list omits it, and handles legacy board, epic, wiki and Finalize-log targets. File clicks, editor selections/prompts and `@` reference search use the old bridge only while its bound session is selected. Lookup errors show Retry instead of falling through to another chat. The adapter keeps the old desktop’s pathname-based tab check in sync; it does not create a native window or restore the compact panel shell. A new desktop receiving `code-mode:open` routes it through `code-view-open.ts` to a subscribed, same-origin main page. If the Hub has not registered hosted-view support, the call returns an explicit **Update the Hub** message. It never falls back to a second session window.

## Layout migration and persistence

The old native width comes from `<userData>/code-mode-layout.json`. Preload exposes its numeric width only to the main page allowed to use Code view. On first layout read, the client seeds `agentHub.codeView.layout` with that width, right-side chat and an expanded column, only if no saved chat layout exists. The normal minimum chat width still applies. An existing layout wins, including its side and collapsed state. Cleanup is acknowledged only after storage succeeds, so an unavailable/full store leaves the native source for retry.

The acknowledgment removes only `code-mode-layout.json`. The width is cached for other Hub origins visited during that app run. Browser orientation and both split sizes remain in `code-mode-browser.json`; masking choices remain in `code-mode-browser-masking.json`. Debug-browser profiles, editor settings, extensions and per-session workspace lifecycle are untouched.

## Editor layout defaults

The hosted workbench now initializes absent sidebar/panel state before ah3 loads, checkpoints only those layout records across runtime origin changes, and reads final state after an accepted close. Saved and ambiguous existing choices win. See [the initializer contract](editor-layout.md) for storage scope, lifecycle ordering, concurrency and recovery.

Card `cfbd2992-2261-49c1-a510-766ab8d719a7` is Partial: named editor profile selection across origin changes remains implementation follow-up `92657ad0-cfc0-40f9-8de8-521e80f50892`. Accounts icon/toggle removal is the intentional locked-build exception; authentication services and commands remain unchanged.

## Automated coverage

`code-view-retirement`, `code-view-open`, `code-view-layout-migration` and client `layoutMigration` cover removal, compatibility and persistence. `App.codeViewOpening` exercises the actual legacy header action and the page an older desktop then loads, including session selection, editor selection delivery, file opens and reference search. `LegacyCodeModePage` covers preload gating, tab/log targets and lookup errors. Browser geometry, drag, capture, masking and focus regressions moved from legacy-window tests to `code-view-browser`, `code-mode-layout` and the existing hosted workbench/host suites. Chat file-reference cases moved to `chatColumn` and the existing Code view/composer tests.

## Manual testing

Use a packaged desktop app for a day and check that session actions never open a second window. Check local and remote sessions, browser resizing/focus, session switching and the four-session unsaved guard, chat-width migration and restart persistence, and both old-client/old-desktop compatibility directions. Confirm design pop-outs and editor import still open their own windows. These native checks remain for epic-completion testing.
