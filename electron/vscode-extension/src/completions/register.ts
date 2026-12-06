/**
 * Tab completions in the Code mode editor: an inline completion provider for
 * files and untitled buffers that asks the user's own model through the
 * gateway in Electron main, and a status bar item to turn completions on or
 * off, globally or for the current language. Tab accepts and Esc dismisses
 * through the editor's own inline suggestions; nothing is rebound.
 *
 * The output channel records failures only (kind and message), never code,
 * prompts or completions.
 */
import * as vscode from 'vscode';
import type { CodeEditorState } from '../../../../shared/codeViewFiles.js';
import type { AiGuard } from '../ai-guard.js';
import type { BridgeSend } from '../bridge-client.js';
import { createCompletionEngine, type EngineState, type StreamFn } from './engine.js';
import { buildCompletionPrompt, completionMode, type Neighbor } from './prompt.js';
import {
  COMPLETION_SETTINGS,
  enabledFor,
  readCompletionSettings,
  type CompletionSettings,
} from './settings.js';
import {
  COMPLETION_SCHEMES,
  isSecretPath,
  matchesAnyGlob,
  MAX_DOCUMENT_CHARS,
  skipReason,
} from './skip.js';
import { completionStatus, type CompletionSkipShown } from './status.js';

export const COMPLETION_COMMANDS = {
  completionsMenu: 'agentHub.completions.menu',
  completionsToggle: 'agentHub.completions.toggle',
  completionsToggleLanguage: 'agentHub.completions.toggleLanguage',
  completionsOpenProviders: 'agentHub.completions.openProviders',
  completionsShowLog: 'agentHub.completions.showLog',
} as const;

export const COMPLETIONS_OUTPUT = 'Agent Hub completions';

/** Lines read around the cursor; the prompt budgets trim them further. */
const LINES_BEFORE = 300;
const LINES_AFTER = 120;
const RECENT_DOCS = 20;
const MAX_NEIGHBORS = 3;

export interface CompletionsDeps {
  onStatus?(state: CodeEditorState['tabCompletion']): void;
  send: BridgeSend | null;
  /** Null when the editor is not connected to Agent Hub. */
  stream: StreamFn | null;
  /** The git-ignore rule and provider readiness; without it neither applies. */
  guard?: AiGuard | null;
  now?: () => number;
}

type MenuItem = vscode.QuickPickItem & { id: string };

export function registerCompletions(context: vscode.ExtensionContext, deps: CompletionsDeps) {
  const now = deps.now ?? (() => Date.now());
  const settings = (): CompletionSettings =>
    readCompletionSettings((key) =>
      vscode.workspace.getConfiguration(COMPLETION_SETTINGS.section).get(key),
    );

  const output = vscode.window.createOutputChannel(COMPLETIONS_OUTPUT);
  let lastLogged = '';
  let countdown: ReturnType<typeof setInterval> | null = null;

  const engine = createCompletionEngine({
    stream:
      deps.stream ??
      (async () => ({
        ok: false,
        error: { kind: 'unavailable', message: 'Not connected.' },
        text: '',
      })),
    debounceMs: () => settings().debounceMs,
    now,
    onState: (state) => {
      logError(state);
      render();
    },
  });

  function logError(state: EngineState): void {
    const line = state.error ? `${state.error.kind}: ${state.error.message}` : '';
    if (line && line !== lastLogged)
      output.appendLine(`[${new Date(now()).toISOString()}] ${line}`);
    lastLogged = line;
  }

  // Most recently viewed documents first, for context from other open files.
  const recent: string[] = [];
  function touch(editor: vscode.TextEditor | undefined): void {
    if (!editor) return;
    const key = editor.document.uri.toString();
    const i = recent.indexOf(key);
    if (i >= 0) recent.splice(i, 1);
    recent.unshift(key);
    recent.length = Math.min(recent.length, RECENT_DOCS);
  }
  touch(vscode.window.activeTextEditor);

  /** The full path a document has or will be saved to; null for a plain untitled buffer. */
  function fullPathOf(doc: vscode.TextDocument): string | null {
    if (doc.uri.scheme === 'file') return doc.uri.fsPath;
    return doc.uri.path.startsWith('/') ? doc.uri.path : null;
  }

  /** Checked on the full path: the relative one drops folders above the workspace root. */
  function isSecretDoc(doc: vscode.TextDocument, relativePath: string): boolean {
    const full = fullPathOf(doc);
    return isSecretPath(relativePath) || (full !== null && isSecretPath(full));
  }

  function relativePathOf(doc: vscode.TextDocument): string {
    if (doc.uri.scheme === 'file') return vscode.workspace.asRelativePath(doc.uri, false);
    // A named untitled buffer carries the path it will be saved to.
    const p = doc.uri.path || 'untitled';
    return p.startsWith('/') ? vscode.workspace.asRelativePath(p, false) : p;
  }

  /**
   * Other open files that may be sent as context, most recent first. A file
   * git ignores is left out, and so is one whose answer is not in yet.
   */
  async function neighborDocs(
    doc: vscode.TextDocument,
    s: CompletionSettings,
  ): Promise<Array<{ doc: vscode.TextDocument; path: string }>> {
    const open = new Map(vscode.workspace.textDocuments.map((d) => [d.uri.toString(), d]));
    const candidates: Array<{ doc: vscode.TextDocument; path: string }> = [];
    for (const key of recent) {
      const other = open.get(key) as vscode.TextDocument | undefined;
      if (!other || key === doc.uri.toString() || other.languageId !== doc.languageId) continue;
      if (!(COMPLETION_SCHEMES as readonly string[]).includes(other.uri.scheme)) continue;
      const path = relativePathOf(other);
      if (isSecretDoc(other, path) || matchesAnyGlob(path, s.ignore)) continue;
      candidates.push({ doc: other, path });
    }
    const guard = deps.guard;
    if (!guard) return candidates.slice(0, MAX_NEIGHBORS);
    const ignored = await Promise.all(candidates.map((c) => guard.ignored(c.doc.uri)));
    return candidates.filter((_, i) => !ignored[i]).slice(0, MAX_NEIGHBORS);
  }

  const provider: vscode.InlineCompletionItemProvider = {
    async provideInlineCompletionItems(document, position, ctx, token) {
      if (!deps.stream) return undefined;
      // Main said no provider is set up: asking would only fail.
      if (deps.guard?.providers()?.completion === false) return undefined;
      const s = settings();
      if (!enabledFor(s, document.languageId)) return undefined;
      const editor = vscode.window.activeTextEditor;
      const selectionEmpty =
        editor && editor.document.uri.toString() === document.uri.toString()
          ? (editor.selections ?? [editor.selection]).every((sel) => sel.isEmpty)
          : true;
      const relativePath = relativePathOf(document);
      const skip = skipReason({
        scheme: document.uri.scheme,
        relativePath,
        fullPath: fullPathOf(document) ?? undefined,
        length: document.lineCount > 50_000 ? Infinity : document.getText().length,
        readOnly: vscode.workspace.fs.isWritableFileSystem(document.uri.scheme) === false,
        selectionEmpty,
        suggestWidgetOpen: !!ctx.selectedCompletionInfo,
        ignoreGlobs: s.ignore,
      });
      if (skip) return undefined;
      const [ignored, nearby] = await Promise.all([
        deps.guard ? deps.guard.ignored(document.uri) : Promise.resolve(false),
        neighborDocs(document, s),
      ]);
      if (ignored || token.isCancellationRequested) return undefined;

      const firstLine = Math.max(0, position.line - LINES_BEFORE);
      const lastLine = Math.min(document.lineCount - 1, position.line + LINES_AFTER);
      const before = document.getText(
        new vscode.Range(new vscode.Position(firstLine, 0), position),
      );
      const after = document.getText(
        new vscode.Range(position, document.lineAt(lastLine).range.end),
      );
      const mode = completionMode(before, after);
      const text = await engine.complete(
        {
          docKey: document.uri.toString(),
          before,
          after,
          mode,
          maxLines: s.maxLines,
          // Read again right before sending: an ignore file may have changed since the check.
          allowed: () =>
            enabledFor(settings(), document.languageId) &&
            (deps.guard?.allowedNow(document.uri) ?? true),
          build: () =>
            buildCompletionPrompt({
              before,
              after,
              languageId: document.languageId,
              relativePath,
              neighbors: nearby
                .filter((n) => deps.guard?.allowedNow(n.doc.uri) ?? true)
                .map((n): Neighbor => ({ path: n.path, text: n.doc.getText() })),
              mode,
              maxLines: s.maxLines,
            }),
        },
        token,
      );
      if (!text || token.isCancellationRequested) return undefined;
      return [new vscode.InlineCompletionItem(text, new vscode.Range(position, position))];
    },
  };

  const item = vscode.window.createStatusBarItem(
    'agentHub.completions',
    vscode.StatusBarAlignment.Right,
    100,
  );
  item.name = 'Agent Hub Tab completions';

  /** Why completions skip the focused document, when the status bar should say so. */
  function shownSkip(
    doc: vscode.TextDocument | undefined,
    s: CompletionSettings,
  ): CompletionSkipShown | null {
    if (!doc || !(COMPLETION_SCHEMES as readonly string[]).includes(doc.uri.scheme)) return null;
    const relativePath = relativePathOf(doc);
    if (isSecretDoc(doc, relativePath)) return 'secret';
    if (matchesAnyGlob(relativePath, s.ignore)) return 'ignore-list';
    if (deps.guard?.peekIgnored(doc.uri) === true) return 'git-ignored';
    if (deps.guard?.blocked(doc.uri)) return 'git-unknown';
    if (deps.guard?.waiting(doc.uri)) return 'git-pending';
    const large = doc.lineCount > 50_000 || doc.getText().length > MAX_DOCUMENT_CHARS;
    return large ? 'too-large' : null;
  }

  function render(): void {
    if (!deps.stream) {
      item.hide();
      return;
    }
    const s = settings();
    const activeDoc = vscode.window.activeTextEditor?.document;
    const languageId = activeDoc?.languageId ?? null;
    const state = engine.state();
    const status = completionStatus({
      enabled: s.enabled,
      languageId,
      languageEnabled: enabledFor(s, languageId ?? undefined),
      inlineSuggestEnabled:
        vscode.workspace.getConfiguration('editor').get('inlineSuggest.enabled') !== false,
      engine: state,
      now: now(),
      providerReady: deps.guard?.providers()?.completion ?? null,
      skipped: shownSkip(activeDoc, s),
    });
    item.text = status.text;
    item.tooltip = status.tooltip;
    item.command = status.opensProviders
      ? COMPLETION_COMMANDS.completionsOpenProviders
      : status.opensSetting
        ? {
            title: 'Open setting',
            command: 'workbench.action.openSettings',
            arguments: [status.opensSetting],
          }
        : COMPLETION_COMMANDS.completionsMenu;
    item.backgroundColor = status.warning
      ? new vscode.ThemeColor('statusBarItem.warningBackground')
      : undefined;
    // Agent Hub draws this item in its whole-window bar. Commands stay registered.
    const labels: Partial<Record<typeof status.kind, string>> = {
      on: 'Tab: on',
      off: 'Tab: off',
      busy: 'Tab: working',
      'off-language': 'Tab: off for language',
      'inline-suggest-off': 'Tab: paused',
      skipped: 'Tab: skipped',
      error: 'Tab: error',
    };
    deps.onStatus?.({
      enabled: s.enabled,
      text: (labels[status.kind] ?? status.text.replace(/\$\([^)]*\)\s*/g, '')).slice(0, 200),
      tooltip: status.tooltip.slice(0, 2000),
    });

    // Count down a rate-limit pause, then show the item as on again.
    const paused = state.pausedUntil !== null && state.pausedUntil > now();
    if (paused && !countdown) countdown = setInterval(render, 1000);
    if (!paused && countdown) {
      clearInterval(countdown);
      countdown = null;
    }
  }

  async function update(key: string, value: unknown): Promise<void> {
    await vscode.workspace
      .getConfiguration(COMPLETION_SETTINGS.section)
      .update(key, value, vscode.ConfigurationTarget.Global);
  }

  async function toggle(): Promise<void> {
    const next = !settings().enabled;
    if (!next) engine.reset();
    await update(COMPLETION_SETTINGS.enabled, next);
  }

  async function toggleLanguage(languageId?: string): Promise<void> {
    const lang = languageId ?? vscode.window.activeTextEditor?.document.languageId;
    if (!lang) return;
    const s = settings();
    const next = s.languages[lang] === false;
    if (!next) engine.reset();
    await update(COMPLETION_SETTINGS.languages, { ...s.languages, [lang]: next });
  }

  async function openProviders(): Promise<void> {
    if (!deps.send) {
      void vscode.window.showWarningMessage(
        'Agent Hub: this editor is not connected to the desktop app.',
      );
      return;
    }
    const reply = await deps.send({ type: 'openAiProviders' });
    if (!reply.ok) void vscode.window.showWarningMessage(`Agent Hub: ${reply.message}`);
  }

  async function menu(): Promise<void> {
    const s = settings();
    const lang = vscode.window.activeTextEditor?.document.languageId;
    const items: MenuItem[] = [
      {
        id: 'toggle',
        label: s.enabled ? 'Turn Tab completions off' : 'Turn Tab completions on',
      },
    ];
    if (lang && s.enabled) {
      items.push({
        id: 'language',
        label:
          s.languages[lang] === false
            ? `Turn Tab completions on for ${lang}`
            : `Turn Tab completions off for ${lang}`,
      });
    }
    items.push(
      { id: 'providers', label: 'Open AI providers settings', description: 'Keys and models' },
      { id: 'log', label: 'Show completion errors' },
    );
    const picked = (await vscode.window.showQuickPick(items, {
      placeHolder: 'Tab completions',
    })) as MenuItem | undefined;
    if (picked?.id === 'toggle') await toggle();
    else if (picked?.id === 'language' && lang) await toggleLanguage(lang);
    else if (picked?.id === 'providers') await openProviders();
    else if (picked?.id === 'log') output.show(true);
  }

  render();
  context.subscriptions.push(
    ...(deps.guard
      ? [
          deps.guard.onDidChange(() => render()),
          // Any provider settings change (a key added, removed or replaced)
          // makes an earlier set-up error stale, even when readiness is unchanged.
          deps.guard.onDidChangeProviders(() => {
            engine.clearSetupError();
            render();
          }),
        ]
      : []),
    vscode.languages.registerInlineCompletionItemProvider(
      COMPLETION_SCHEMES.map((scheme) => ({ scheme })),
      provider,
    ),
    item,
    output,
    vscode.commands.registerCommand(COMPLETION_COMMANDS.completionsMenu, () => menu()),
    vscode.commands.registerCommand(COMPLETION_COMMANDS.completionsToggle, () => toggle()),
    vscode.commands.registerCommand(COMPLETION_COMMANDS.completionsToggleLanguage, () =>
      toggleLanguage(),
    ),
    vscode.commands.registerCommand(COMPLETION_COMMANDS.completionsOpenProviders, () =>
      openProviders(),
    ),
    vscode.commands.registerCommand(COMPLETION_COMMANDS.completionsShowLog, () =>
      output.show(true),
    ),
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      touch(editor);
      render();
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (
        e.affectsConfiguration(COMPLETION_SETTINGS.section) ||
        e.affectsConfiguration('editor.inlineSuggest')
      ) {
        // Pending requests were built from the old settings.
        if (e.affectsConfiguration(COMPLETION_SETTINGS.section)) engine.reset();
        render();
      }
    }),
    // Back from Settings, AI providers: try again at once.
    vscode.window.onDidChangeWindowState((state) => {
      if (state.focused) {
        engine.resume();
        render();
      }
    }),
    {
      dispose: () => {
        if (countdown) clearInterval(countdown);
        engine.dispose();
      },
    },
  );
  return { engine, provider, render };
}
