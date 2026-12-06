import type * as vscode from 'vscode';
import {
  fireConfigurationChange,
  mockDocument,
  mockState,
  Position,
  resetVscodeMock,
  Selection,
  Uri,
  window,
} from '../../test/vscode-mock.js';
import type { AiRequest, AiStreamResult } from '../../../code-mode-ai-protocol.js';
import type { BridgeSend } from '../bridge-client.js';
import type { StreamFn } from './engine.js';
import { COMPLETION_COMMANDS, COMPLETIONS_OUTPUT, registerCompletions } from './register.js';

const ROOT = '/work/session-1';

function okResult(text: string): AiStreamResult {
  return {
    ok: true,
    text,
    finishReason: 'stop',
    usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: null },
    provider: 'openai',
    model: 'm',
  };
}

function setup(
  opts: { answer?: AiStreamResult; stream?: StreamFn | null; send?: BridgeSend } = {},
) {
  mockState.workspaceFolders = [{ uri: { fsPath: ROOT } }];
  mockState.settings.set('agentHub.completions.debounceMs', 0);
  const requests: AiRequest[] = [];
  const stream: StreamFn = vi.fn(async (request: AiRequest, o) => {
    requests.push(request);
    const answer = opts.answer ?? okResult('1 + 2;');
    if (answer.ok) o.onDelta(answer.text);
    return answer;
  });
  const send = opts.send ?? vi.fn<BridgeSend>(async () => ({ ok: true }));
  const context = { subscriptions: [] as Array<{ dispose(): unknown }> };
  const onStatus = vi.fn();
  const registered = registerCompletions(context as unknown as vscode.ExtensionContext, {
    send,
    stream: opts.stream === undefined ? stream : opts.stream,
    now: () => 0,
    onStatus,
  });
  const provider = mockState.inlineProviders[0];
  const item = mockState.statusItems.find((i) => i.id === 'agentHub.completions')!;
  return { registered, provider, item, requests, send, stream, context, onStatus };
}

function doc(path: string, text: string, languageId = 'typescript') {
  const d = mockDocument(path, text, languageId);
  return d;
}

function focus(d: ReturnType<typeof doc>, at: Position, anchor: Position = at) {
  const editor = {
    document: d,
    selection: new Selection(anchor, at),
    selections: [new Selection(anchor, at)],
  };
  mockState.activeTextEditor = editor;
  for (const l of mockState.activeEditorListeners) l(editor);
  return editor;
}

const token = () => ({
  isCancellationRequested: false,
  onCancellationRequested: () => ({ dispose() {} }),
});

async function provide(
  h: ReturnType<typeof setup>,
  d: ReturnType<typeof doc>,
  at: Position,
  ctx: Record<string, unknown> = {},
) {
  const p = h.provider.provider as vscode.InlineCompletionItemProvider;
  return (await p.provideInlineCompletionItems(
    d as unknown as vscode.TextDocument,
    at as unknown as vscode.Position,
    { triggerKind: 1, selectedCompletionInfo: undefined, ...ctx } as vscode.InlineCompletionContext,
    token() as unknown as vscode.CancellationToken,
  )) as Array<{ insertText: string; range: { start: Position; end: Position } }> | undefined;
}

beforeEach(() => resetVscodeMock());

describe('Tab completions provider', () => {
  it('registers for files and untitled buffers only', () => {
    const h = setup();
    expect(h.provider.selector).toEqual([{ scheme: 'file' }, { scheme: 'untitled' }]);
  });

  it('shows the model answer as ghost text at the cursor', async () => {
    const h = setup();
    const d = doc(`${ROOT}/src/a.ts`, 'const x = \nconsole.log(x);');
    const at = new Position(0, 10);
    focus(d, at);
    const items = await provide(h, d, at);
    expect(items).toHaveLength(1);
    expect(items![0].insertText).toBe('1 + 2;');
    expect(items![0].range.start).toEqual(at);
    expect(items![0].range.end).toEqual(at);
    expect(h.requests[0]).toMatchObject({
      purpose: 'completion',
      prompt: 'const x = ',
      suffix: '\nconsole.log(x);',
    });
    expect(h.requests[0].system).toContain('File: src/a.ts');
  });

  it('adds recently viewed open files of the same language as context', async () => {
    const h = setup();
    const other = doc(`${ROOT}/src/util.ts`, 'export function add(a: number, b: number) {}');
    const python = doc(`${ROOT}/tool.py`, 'def nope(): pass', 'python');
    const secret = doc(`${ROOT}/.env.ts`, 'API_KEY=xyz');
    mockState.textDocuments.push(other as never, python as never, secret as never);
    focus(python, new Position(0, 0));
    focus(secret, new Position(0, 0));
    focus(other, new Position(0, 0));
    const d = doc(`${ROOT}/src/a.ts`, 'add(');
    mockState.textDocuments.push(d as never);
    focus(d, new Position(0, 4));
    await provide(h, d, new Position(0, 4));
    const system = h.requests[0].system ?? '';
    expect(system).toContain('--- src/util.ts');
    expect(system).not.toContain('nope');
    expect(system).not.toContain('API_KEY');
  });

  it('skips secret files, ignored files, selections and the suggest widget', async () => {
    const h = setup();
    const env = doc(`${ROOT}/.env`, 'TOKEN=');
    focus(env, new Position(0, 6));
    expect(await provide(h, env, new Position(0, 6))).toBeUndefined();

    mockState.settings.set('agentHub.completions.ignore', ['generated/**']);
    const gen = doc(`${ROOT}/generated/api.ts`, 'x');
    focus(gen, new Position(0, 1));
    expect(await provide(h, gen, new Position(0, 1))).toBeUndefined();

    const d = doc(`${ROOT}/src/a.ts`, 'const x = 1;');
    focus(d, new Position(0, 5), new Position(0, 0));
    expect(await provide(h, d, new Position(0, 5))).toBeUndefined();

    focus(d, new Position(0, 5));
    expect(
      await provide(h, d, new Position(0, 5), { selectedCompletionInfo: { range: {}, text: 'x' } }),
    ).toBeUndefined();
    expect(h.requests).toHaveLength(0);
  });

  it('keeps named untitled secret buffers out of requests and context', async () => {
    const h = setup();
    const envBuffer = {
      ...doc(`${ROOT}/.env`, 'API_KEY=xyz'),
      uri: new Uri('untitled', `${ROOT}/.env`, ''),
    };
    mockState.textDocuments.push(envBuffer as never);
    focus(envBuffer as never, new Position(0, 11));
    expect(await provide(h, envBuffer as never, new Position(0, 11))).toBeUndefined();
    expect(h.requests).toHaveLength(0);

    const envTs = {
      ...doc(`${ROOT}/.env`, 'API_KEY=xyz', 'typescript'),
      uri: new Uri('untitled', `${ROOT}/secrets.ts`, ''),
    };
    mockState.textDocuments.push(envTs as never);
    focus(envTs as never, new Position(0, 0));
    const d = doc(`${ROOT}/src/a.ts`, 'const x = ');
    mockState.textDocuments.push(d as never);
    focus(d, new Position(0, 10));
    await provide(h, d, new Position(0, 10));
    expect(h.requests).toHaveLength(1);
    expect(h.requests[0].system).not.toContain('API_KEY');
  });

  it('drops a request waiting in the debounce when completions are turned off', async () => {
    const h = setup();
    mockState.settings.set('agentHub.completions.debounceMs', 50);
    const d = doc(`${ROOT}/src/a.ts`, 'const x = ');
    focus(d, new Position(0, 10));
    const pending = provide(h, d, new Position(0, 10));
    await mockState.commands.get(COMPLETION_COMMANDS.completionsToggle)!();
    expect(await pending).toBeUndefined();
    expect(h.requests).toHaveLength(0);
  });

  it('keeps files of a workspace opened inside a secret folder out of requests and context', async () => {
    const h = setup();
    mockState.workspaceFolders = [{ uri: { fsPath: '/home/u/.ssh' } }];
    const config = doc('/home/u/.ssh/config', 'Host prod');
    mockState.textDocuments.push(config as never);
    focus(config, new Position(0, 9));
    expect(await provide(h, config, new Position(0, 9))).toBeUndefined();
    expect(h.requests).toHaveLength(0);

    const awsNote = {
      ...doc('/home/u/.aws/notes.ts', 'const KEY = "AKIA";'),
      uri: new Uri('untitled', '/home/u/.aws/notes.ts', ''),
    };
    mockState.textDocuments.push(awsNote as never);
    focus(awsNote as never, new Position(0, 0));
    expect(await provide(h, awsNote as never, new Position(0, 0))).toBeUndefined();

    mockState.workspaceFolders = [{ uri: { fsPath: ROOT } }];
    const d = doc(`${ROOT}/src/a.ts`, 'const x = ');
    mockState.textDocuments.push(d as never);
    focus(d, new Position(0, 10));
    await provide(h, d, new Position(0, 10));
    expect(h.requests).toHaveLength(1);
    expect(h.requests[0].system).not.toContain('AKIA');
    expect(h.requests[0].system).not.toContain('Host prod');
  });

  it('skips documents on a read-only file system', async () => {
    const h = setup();
    mockState.readOnlySchemes.add('file');
    const d = doc(`${ROOT}/src/a.ts`, 'const x = ');
    focus(d, new Position(0, 10));
    expect(await provide(h, d, new Position(0, 10))).toBeUndefined();
    expect(h.requests).toHaveLength(0);
  });

  it('honours the global and per-language switches', async () => {
    const h = setup();
    const d = doc(`${ROOT}/src/a.ts`, 'const x = ');
    focus(d, new Position(0, 10));
    mockState.settings.set('agentHub.completions.languages', { typescript: false });
    expect(await provide(h, d, new Position(0, 10))).toBeUndefined();
    mockState.settings.set('agentHub.completions.languages', {});
    mockState.settings.set('agentHub.completions.enabled', false);
    expect(await provide(h, d, new Position(0, 10))).toBeUndefined();
    expect(h.requests).toHaveLength(0);
  });

  it('does nothing when the editor is not connected', async () => {
    const h = setup({ stream: null });
    const d = doc(`${ROOT}/src/a.ts`, 'const x = ');
    expect(await provide(h, d, new Position(0, 10))).toBeUndefined();
    expect(h.item.visible).toBe(false);
  });
});

describe('Tab completions status item', () => {
  it('toggles completions globally and for the current language from the menu', async () => {
    const h = setup();
    const d = doc(`${ROOT}/a.py`, 'x = ', 'python');
    focus(d, new Position(0, 4));
    expect(h.item.text).toBe('$(sparkle) Tab');
    expect(h.item.command).toBe(COMPLETION_COMMANDS.completionsMenu);

    mockState.quickPickAnswer = { id: 'language' };
    await mockState.commands.get(COMPLETION_COMMANDS.completionsMenu)!();
    expect(mockState.settings.get('agentHub.completions.languages')).toEqual({ python: false });
    expect(h.item.tooltip).toContain('off for python');

    mockState.quickPickAnswer = { id: 'language' };
    await mockState.commands.get(COMPLETION_COMMANDS.completionsMenu)!();
    expect(mockState.settings.get('agentHub.completions.languages')).toEqual({ python: true });

    await mockState.commands.get(COMPLETION_COMMANDS.completionsToggle)!();
    expect(mockState.settings.get('agentHub.completions.enabled')).toBe(false);
    expect(h.item.tooltip).toContain('Tab completions are off.');
  });

  it('points at Settings, AI providers when no provider is configured', async () => {
    const h = setup({
      answer: {
        ok: false,
        error: { kind: 'no_provider', message: 'No provider is set for completions.' },
        text: '',
      },
    });
    const d = doc(`${ROOT}/src/a.ts`, 'const x = ');
    focus(d, new Position(0, 10));
    expect(await provide(h, d, new Position(0, 10))).toBeUndefined();
    expect(h.item.text).toBe('$(gear) Tab: set up');
    expect(h.item.command).toBe(COMPLETION_COMMANDS.completionsOpenProviders);
    // Quiet: no popup while typing, one line in the output channel.
    expect(window.showWarningMessage).not.toHaveBeenCalled();
    expect(window.showErrorMessage).not.toHaveBeenCalled();
    expect(mockState.output.get(COMPLETIONS_OUTPUT)).toEqual([
      expect.stringContaining('no_provider: No provider is set for completions.'),
    ]);

    await mockState.commands.get(COMPLETION_COMMANDS.completionsOpenProviders)!();
    expect(h.send).toHaveBeenCalledWith({ type: 'openAiProviders' });
  });

  it('never writes code or completions to the output channel', async () => {
    const h = setup({
      answer: {
        ok: false,
        error: { kind: 'provider_error', message: 'Upstream 500.' },
        text: 'secret',
      },
    });
    const d = doc(`${ROOT}/src/a.ts`, 'const password = ');
    focus(d, new Position(0, 17));
    await provide(h, d, new Position(0, 17));
    const log = (mockState.output.get(COMPLETIONS_OUTPUT) ?? []).join('\n');
    expect(log).toContain('provider_error');
    expect(log).not.toContain('password');
    expect(log).not.toContain('secret');
    expect(h.item.tooltip).toContain('Upstream 500.');
  });

  it("says so when the editor's inline suggestions are off", () => {
    const h = setup();
    mockState.settings.set('editor.inlineSuggest.enabled', false);
    fireConfigurationChange('editor.inlineSuggest.enabled');
    expect(h.item.text).toBe('$(warning) Tab');
    expect(h.item.tooltip).toContain('editor.inlineSuggest.enabled');
  });

  it('opens Settings through the bridge and reports a failure', async () => {
    const send = vi.fn<BridgeSend>(async () => ({
      ok: false,
      error: 'unavailable',
      message: 'Could not open Settings in the desktop app.',
    }));
    setup({ send });
    mockState.quickPickAnswer = { id: 'providers' };
    await mockState.commands.get(COMPLETION_COMMANDS.completionsMenu)!();
    expect(send).toHaveBeenCalledWith({ type: 'openAiProviders' });
    expect(window.showWarningMessage).toHaveBeenCalledWith(
      'Agent Hub: Could not open Settings in the desktop app.',
    );
  });

  it('uses untitled buffer names as the path', async () => {
    const h = setup();
    const d = { ...doc('Untitled-1', 'let a = '), uri: new Uri('untitled', 'Untitled-1', '') };
    focus(d as never, new Position(0, 8));
    await provide(h, d as never, new Position(0, 8));
    expect(h.requests[0].system).toContain('File: Untitled-1');
  });
});

it('publishes completion state to the app while keeping editor commands and hiding the duplicate item', async () => {
  const h = setup();
  expect(h.item.visible).toBe(false);
  expect(h.onStatus).toHaveBeenLastCalledWith(
    expect.objectContaining({ enabled: true, text: 'Tab: on' }),
  );
  await mockState.commands.get(COMPLETION_COMMANDS.completionsToggle)!();
  fireConfigurationChange('agentHub.completions');
  expect(h.onStatus).toHaveBeenLastCalledWith(
    expect.objectContaining({ enabled: false, text: 'Tab: off' }),
  );
  for (const sub of h.context.subscriptions) sub.dispose();
});
