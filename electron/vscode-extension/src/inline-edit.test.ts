import type * as vscode from 'vscode';
import {
  CodeLens,
  memento,
  mockEditor,
  mockState,
  MockTextDocument,
  fireDocumentOpen,
  Position,
  Range,
  resetVscodeMock,
  Selection,
  window,
  type MockCommentThread,
  type MockTextEditor,
} from '../test/vscode-mock.js';
import type { AiError, AiRequest, AiStreamResult } from '../../code-mode-ai-protocol.js';
import type { EditorBridgeRequest } from '../../code-mode-editor-protocol.js';
import type { StreamAiOptions } from './ai-client.js';
import type { AiGuard } from './ai-guard.js';
import type { BridgeSend } from './bridge-client.js';
import { registerAgentChanges } from './agent-changes.js';
import { registerHunkReview } from './hunk-review.js';
import { INLINE_EDIT_LIMITS } from './inline-edit-model.js';
import {
  INLINE_EDIT_COMMANDS,
  INLINE_EDIT_CONTROLLER_ID,
  INLINE_EDIT_STATE_KEY,
  registerInlineEdit,
  type AskInstruction,
} from './inline-edit.js';

const FOLDER = '/work/session-1';
const asDoc = (doc: MockTextDocument) => doc as unknown as vscode.TextDocument;
const lines = (...l: string[]) => l.join('\n');
const SOURCE = lines('class A {', '  f() {', '    return 1;', '  }', '}');
const flush = () => new Promise((r) => setTimeout(r, 5));

interface Call {
  request: AiRequest;
  opts: StreamAiOptions;
  resolve(result: AiStreamResult): void;
}

function fakeStream() {
  const calls: Call[] = [];
  const stream = vi.fn(
    (request: AiRequest, opts: StreamAiOptions) =>
      new Promise<AiStreamResult>((resolve) => {
        // As the real client: an abort settles the request as cancelled.
        opts.signal?.addEventListener('abort', () =>
          resolve({ ok: false, error: { kind: 'cancelled', message: 'Cancelled.' }, text: '' }),
        );
        calls.push({ request, opts, resolve });
      }),
  );
  return { stream, calls, last: () => calls[calls.length - 1] };
}

const done = (text: string): AiStreamResult => ({
  ok: true,
  text,
  finishReason: 'stop',
  usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: null },
  provider: 'openai',
  model: 'm',
});

/** Stream `text` in small pieces, then finish. */
async function answer(call: Call, text: string): Promise<void> {
  for (let i = 0; i < text.length; i += 7) call.opts.onDelta?.(text.slice(i, i + 7));
  await flush();
  call.resolve(done(text));
  await flush();
}

function setup(
  opts: {
    text?: string;
    selection?: Selection;
    scheme?: string;
    answers?: Array<string | undefined>;
    register?: boolean;
    guard?: AiGuard;
  } = {},
) {
  const path = opts.scheme === 'untitled' ? 'Untitled-1' : `${FOLDER}/src/a.ts`;
  const doc = new MockTextDocument(path, opts.text ?? SOURCE, opts.scheme);
  mockState.textDocuments.push(doc);
  const editor = mockEditor(doc);
  editor.selection = opts.selection ?? new Selection(new Position(1, 0), new Position(3, 3));
  mockState.visibleEditors.push(editor);
  mockState.activeTextEditor = editor;
  const answers = [...(opts.answers ?? ['make it async'])];
  const ask = vi.fn<AskInstruction>(async () => answers.shift());
  const send = vi.fn<BridgeSend>(async (_msg: EditorBridgeRequest) => ({ ok: true }));
  const { stream, calls, last } = fakeStream();
  const ctx = {
    subscriptions: [] as Array<{ dispose(): unknown }>,
    workspaceState: memento(),
  } as unknown as vscode.ExtensionContext;
  const inline = registerInlineEdit(ctx, {
    stream,
    send,
    folder: FOLDER,
    ask,
    renderMs: 0,
    guard: opts.guard,
  });
  return { doc, editor, ask, send, stream, calls, last, inline, answers, ctx };
}

const run = (id: string, ...args: unknown[]) =>
  mockState.commands.get(id)!(...args) as Promise<void>;

/** Start an edit; it stays streaming until the test answers. */
async function start(): Promise<{ done: Promise<void> }> {
  const done = run(INLINE_EDIT_COMMANDS.inlineEdit);
  await flush();
  return { done };
}

const ASYNC = lines('  async f() {', '    return 1;', '  }');

function thread(): MockCommentThread | undefined {
  const c = mockState.commentControllers.find((x) => x.id === INLINE_EDIT_CONTROLLER_ID)!;
  return c.threads.filter((t) => !t.disposed).at(-1);
}

function inlineLenses(doc: MockTextDocument): string[] {
  const p = mockState.codeLensProviders.find((x) => Array.isArray(x.selector))!.provider;
  return ((p.provideCodeLenses(doc) ?? []) as CodeLens[]).map((l) => l.command!.title);
}

function typeKey(match: (options: Record<string, unknown>) => boolean): string {
  return mockState.decorationTypes.find((t) => match(t.options as Record<string, unknown>))!.key;
}
/** Decorations are set as ranges or as options holding one. */
const lineOf = (d: unknown) => ((d as { range?: Range }).range ?? (d as Range)).start.line;
const removedLines = (editor: MockTextEditor) =>
  (editor.decorations.get(typeKey((o) => o.textDecoration === 'line-through')) ?? []).map(lineOf);

const stateKey = () =>
  mockState.executed
    .filter((e) => e.id === 'setContext' && e.args[0] === INLINE_EDIT_STATE_KEY)
    .at(-1)?.args[1];

beforeEach(() => resetVscodeMock());

describe('inline edit', () => {
  it('sends the instruction with the selected lines and context through the gateway', async () => {
    const t = setup();
    const started = await start();
    expect(t.ask).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Agent Hub: Edit lines 2 to 4', history: [] }),
    );
    const req = t.last().request;
    expect(req.purpose).toBe('edit');
    const prompt = req.messages![0].content;
    expect(prompt).toContain('File: src/a.ts (typescript)');
    expect(prompt).toContain('<selection>\n  f() {\n    return 1;\n  }\n</selection>');
    expect(prompt).toContain('<before>\nclass A {\n</before>');
    expect(prompt).toContain('<after>\n}\n</after>');
    expect(prompt).toContain('Instruction: make it async');
    await answer(t.last(), ASYNC);
    await started.done;
  });

  it('streams the preview without touching the buffer, then waits for Accept', async () => {
    mockState.settings.set('files.autoSave', 'afterDelay');
    const t = setup();
    const started = await start();
    expect(stateKey()).toBe('streaming');
    expect(inlineLenses(t.doc)).toEqual(['$(loading~spin) Agent Hub edit: writing', 'Stop (Esc)']);

    t.last().opts.onDelta?.('```ts\n  async f() {\n    return 1;\n    ret');
    await flush();
    expect(t.inline.pending(asDoc(t.doc))!.proposal).toEqual(['  async f() {', '    return 1;']);
    expect(removedLines(t.editor)).toEqual([1]);
    expect(thread()!.comments[0].body).toMatchObject({
      value: expect.stringContaining('-  f() {\n+  async f() {'),
    });

    t.last().opts.onDelta?.('urn\n  }\n```\n');
    t.last().resolve(done('```ts\n' + ASYNC + '\n```\n'));
    await started.done;
    expect(t.inline.pending(asDoc(t.doc))).toMatchObject({ phase: 'ready' });
    expect(stateKey()).toBe('ready');
    expect(inlineLenses(t.doc)).toEqual([
      '$(check) Accept edit (Ctrl+Enter)',
      '$(discard) Reject edit (Esc)',
      '$(edit) Refine edit',
    ]);
    // Nothing was written: no edit, still clean, so auto-save has nothing to write.
    expect(t.doc.text).toBe(SOURCE);
    expect(t.doc.isDirty).toBe(false);
    expect(t.editor.edits).toEqual([]);
    expect(mockState.appliedEdits).toEqual([]);
    expect(t.doc.undoStack).toEqual([]);
  });

  it('accepts as exactly one undo step; one undo brings the original back', async () => {
    const t = setup();
    const started = await start();
    await answer(t.last(), ASYNC);
    await started.done;
    await run(INLINE_EDIT_COMMANDS.inlineAccept);
    expect(t.doc.text).toBe(lines('class A {', ASYNC, '}'));
    expect(t.editor.edits).toEqual([{ undoStopBefore: true, undoStopAfter: true }]);
    expect(t.doc.undoStack).toHaveLength(1);
    expect(t.inline.pending(asDoc(t.doc))).toBeNull();
    expect(thread()).toBeUndefined();
    expect(removedLines(t.editor)).toEqual([]);
    expect(t.editor.selection.start).toEqual(new Position(1, 0));
    expect(t.editor.selection.end).toEqual(new Position(3, 3));
    t.doc.undo();
    expect(t.doc.text).toBe(SOURCE);
    expect(t.doc.isDirty).toBe(false);
  });

  it('rejects by restoring text, selection and clean state with no undo trace', async () => {
    const t = setup();
    const selection = t.editor.selection;
    const started = await start();
    await answer(t.last(), ASYNC);
    await started.done;
    t.editor.selection = new Selection(new Position(0, 0), new Position(0, 0));
    await run(INLINE_EDIT_COMMANDS.inlineReject);
    expect(t.doc.text).toBe(SOURCE);
    expect(t.doc.isDirty).toBe(false);
    expect(t.doc.undoStack).toEqual([]);
    expect(t.editor.selection).toEqual(selection);
    expect(t.inline.pending(asDoc(t.doc))).toBeNull();
    expect(thread()).toBeUndefined();
    expect(inlineLenses(t.doc)).toEqual([]);
    expect(stateKey()).toBe('');
  });

  it('refines on the pending proposal twice and still accepts as one undo step', async () => {
    const t = setup({ answers: ['make it async', 'return 2', 'add a comment'] });
    const started = await start();
    await answer(t.last(), ASYNC);
    await started.done;

    const r1 = { done: run(INLINE_EDIT_COMMANDS.inlineRefine) };
    await flush();
    expect(t.last().request.messages!.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(t.last().request.messages![1].content).toBe(`<replacement>\n${ASYNC}\n</replacement>`);
    const second = lines('  async f() {', '    return 2;', '  }');
    await answer(t.last(), second);
    await r1.done;

    const r2 = { done: run(INLINE_EDIT_COMMANDS.inlineRefine) };
    await flush();
    const msgs = t.last().request.messages!;
    expect(msgs).toHaveLength(5);
    expect(msgs[3].content).toBe(`<replacement>\n${second}\n</replacement>`);
    expect(msgs[4].content).toContain('add a comment');
    expect(t.ask).toHaveBeenLastCalledWith(
      expect.objectContaining({ history: ['return 2', 'make it async'] }),
    );
    const third = lines('  // async now', '  async f() {', '    return 2;', '  }');
    await answer(t.last(), third);
    await r2.done;
    expect(t.inline.pending(asDoc(t.doc))).toMatchObject({ phase: 'ready', rounds: 2 });
    expect(t.doc.text).toBe(SOURCE);

    await run(INLINE_EDIT_COMMANDS.inlineAccept);
    expect(t.doc.text).toBe(lines('class A {', third, '}'));
    expect(t.editor.edits).toHaveLength(1);
    t.doc.undo();
    expect(t.doc.text).toBe(SOURCE);
  });

  it('works on an untitled buffer', async () => {
    const t = setup({ scheme: 'untitled' });
    const started = await start();
    expect(t.last().request.messages![0].content).toContain('File: Untitled-1 (typescript)');
    await answer(t.last(), ASYNC);
    await started.done;
    expect(t.doc.text).toBe(SOURCE);
    await run(INLINE_EDIT_COMMANDS.inlineAccept);
    expect(t.doc.text).toBe(lines('class A {', ASYNC, '}'));
  });

  it('writes new code on an empty line at the indentation around it', async () => {
    const text = lines('class A {', '  f() {', '', '  }', '}');
    const t = setup({ text, selection: new Selection(new Position(2, 0), new Position(2, 0)) });
    const started = await start();
    expect(t.ask).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Agent Hub: Write code at line 3' }),
    );
    expect(t.last().request.system).toMatch(/empty line/);
    await answer(t.last(), 'console.log(1);\nreturn 2;');
    await started.done;
    await run(INLINE_EDIT_COMMANDS.inlineAccept);
    expect(t.doc.text).toBe(
      lines('class A {', '  f() {', '  console.log(1);', '  return 2;', '  }', '}'),
    );
  });

  it('cancels mid-stream with Esc: the request is aborted and the original stays', async () => {
    const t = setup();
    const selection = t.editor.selection;
    const started = await start();
    const call = t.last();
    call.opts.onDelta?.('  async f() {\n');
    await flush();
    await run(INLINE_EDIT_COMMANDS.inlineReject);
    await started.done;
    expect(call.opts.signal!.aborted).toBe(true);
    expect(t.inline.pending(asDoc(t.doc))).toBeNull();
    expect(t.doc.text).toBe(SOURCE);
    expect(t.editor.selection).toEqual(selection);
    // Late pieces change nothing.
    call.opts.onDelta?.('more\n');
    expect(t.inline.pending(asDoc(t.doc))).toBeNull();
    expect(window.showWarningMessage).not.toHaveBeenCalled();
  });

  it('stopping a refine goes back to the proposal before it', async () => {
    const t = setup({ answers: ['make it async', 'return 2'] });
    const started = await start();
    await answer(t.last(), ASYNC);
    await started.done;
    const r = { done: run(INLINE_EDIT_COMMANDS.inlineRefine) };
    await flush();
    await run(INLINE_EDIT_COMMANDS.inlineReject);
    await r.done;
    expect(t.inline.pending(asDoc(t.doc))).toMatchObject({
      phase: 'ready',
      rounds: 0,
      proposal: ASYNC.split('\n'),
    });
  });

  it('cancels the pending edit when its lines change, and moves it for changes above', async () => {
    const t = setup();
    const started = await start();
    await answer(t.last(), ASYNC);
    await started.done;

    // A line added above moves the edit down.
    t.doc.replace(0, 0, '// header\n');
    expect(t.inline.pending(asDoc(t.doc))).toMatchObject({ phase: 'ready' });
    await run(INLINE_EDIT_COMMANDS.inlineAccept);
    expect(t.doc.text).toBe(lines('// header', 'class A {', ASYNC, '}'));

    // Typing inside the pending lines cancels.
    t.doc.setText(SOURCE, false);
    t.editor.selection = new Selection(new Position(1, 0), new Position(3, 3));
    t.answers.push('again');
    const again = await start();
    await answer(t.last(), ASYNC);
    await again.done;
    const at = t.doc.offsetAt(new Position(2, 4));
    t.doc.replace(at, at, 'x');
    expect(t.inline.pending(asDoc(t.doc))).toBeNull();
    expect(window.showInformationMessage).toHaveBeenCalledWith(
      'Agent Hub edit: the lines being edited changed, so the pending edit was cancelled.',
    );
  });

  it('restores the selection where the code moved after lines were added above', async () => {
    const t = setup();
    const started = await start();
    await answer(t.last(), ASYNC);
    await started.done;
    t.doc.replace(0, 0, '// header\n');
    await run(INLINE_EDIT_COMMANDS.inlineReject);
    expect(t.editor.selection).toEqual(new Selection(new Position(2, 0), new Position(4, 3)));
    expect(t.doc.getText(t.editor.selection)).toBe(lines('  f() {', '    return 1;', '  }'));
  });

  it('keeps the edit when the whole line above is deleted, and accepts it shifted', async () => {
    const t = setup();
    const started = await start();
    await answer(t.last(), ASYNC);
    await started.done;
    // 'class A {\n' ends exactly where the edit starts.
    t.doc.replace(0, 'class A {\n'.length, '');
    expect(t.inline.pending(asDoc(t.doc))).toMatchObject({ phase: 'ready' });
    await run(INLINE_EDIT_COMMANDS.inlineAccept);
    expect(t.doc.text).toBe(lines(ASYNC, '}'));
  });

  it('cancels for an insertion at the start or a joined line break', async () => {
    const t = setup({ answers: ['a', 'b'] });
    let started = await start();
    await answer(t.last(), ASYNC);
    await started.done;
    const at = t.doc.offsetAt(new Position(1, 0));
    t.doc.replace(at, at, 'x');
    expect(t.inline.pending(asDoc(t.doc))).toBeNull();

    t.doc.setText(SOURCE, false);
    t.editor.selection = new Selection(new Position(1, 0), new Position(3, 3));
    started = await start();
    await answer(t.last(), ASYNC);
    await started.done;
    // Deleting the line break above joins 'class A {' onto the first edited line.
    const nl = t.doc.offsetAt(new Position(1, 0)) - 1;
    t.doc.replace(nl, nl + 1, '');
    expect(t.inline.pending(asDoc(t.doc))).toBeNull();
  });

  it('cancels a streaming edit when an agent turn rewrites the file', async () => {
    const t = setup();
    const started = await start();
    const call = t.last();
    t.doc.setText(lines('rewritten', 'by', 'the agent'));
    await started.done;
    expect(call.opts.signal!.aborted).toBe(true);
    expect(t.inline.pending(asDoc(t.doc))).toBeNull();
    expect(t.doc.text).toBe(lines('rewritten', 'by', 'the agent'));
  });

  it('asks before replacing a pending edit with a new one', async () => {
    const t = setup({ answers: ['make it async', 'second'] });
    const started = await start();
    await answer(t.last(), ASYNC);
    await started.done;
    mockState.answers.push(undefined);
    await run(INLINE_EDIT_COMMANDS.inlineEdit);
    expect(t.inline.pending(asDoc(t.doc))).toMatchObject({ phase: 'ready' });
    expect(t.stream).toHaveBeenCalledTimes(1);
    // A different range is selected before discarding: the new edit takes it.
    t.editor.selection = new Selection(new Position(0, 0), new Position(0, 9));
    mockState.answers.push('Discard');
    const next = await start();
    expect(t.stream).toHaveBeenCalledTimes(2);
    expect(t.last().request.messages![0].content).toContain('Instruction: second');
    expect(t.last().request.messages![0].content).toContain('<selection>\nclass A {\n</selection>');
    expect(t.ask).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: 'Agent Hub: Edit line 1' }),
    );
    await answer(t.last(), ASYNC);
    await next.done;
  });

  it('refuses a selection over the size cap before asking', async () => {
    const big = 'x'.repeat(INLINE_EDIT_LIMITS.maxSelectionChars + 10);
    const t = setup({
      text: big,
      selection: new Selection(new Position(0, 0), new Position(0, 5)),
    });
    await run(INLINE_EDIT_COMMANDS.inlineEdit);
    expect(t.ask).not.toHaveBeenCalled();
    expect(t.stream).not.toHaveBeenCalled();
    expect(window.showWarningMessage.mock.calls[0][0]).toMatch(/Select fewer lines/);
  });

  describe('errors', () => {
    async function failWith(error: AiError, choice?: string) {
      const t = setup();
      if (choice) mockState.answers.push(choice);
      const started = await start();
      t.last().resolve({ ok: false, error, text: '' });
      await started.done;
      await flush();
      return t;
    }

    it('offers AI providers for a missing provider and opens it through the bridge', async () => {
      const t = await failWith({ kind: 'no_provider', message: 'x' }, 'Open AI providers');
      expect(window.showWarningMessage).toHaveBeenCalledWith(
        expect.stringMatching(/^Agent Hub edit: No AI provider is chosen/),
        'Open AI providers',
      );
      expect(t.send).toHaveBeenCalledWith({ type: 'openAiProviders' });
      expect(t.inline.pending(asDoc(t.doc))).toBeNull();
      expect(t.doc.text).toBe(SOURCE);
    });

    it.each([
      [{ kind: 'bad_key', message: 'x' }, /API key/, true],
      [{ kind: 'rate_limited', message: 'x', retryAfterSeconds: 9 }, /Try again in 9 s/, false],
      [{ kind: 'context_too_long', message: 'x' }, /Select fewer lines/, false],
      [{ kind: 'timeout', message: 'x' }, /did not answer in time/, false],
    ] as const)('says what went wrong for %o', async (error, text, settings) => {
      const t = await failWith(error);
      const [message, ...actions] = window.showWarningMessage.mock.calls[0];
      expect(message).toMatch(text);
      expect(actions).toEqual(settings ? ['Open AI providers'] : []);
      expect(t.inline.pending(asDoc(t.doc))).toBeNull();
      expect(t.send).not.toHaveBeenCalled();
    });

    it('drops an answer cut off at the output limit', async () => {
      const t = setup();
      const started = await start();
      t.last().resolve({ ...done(ASYNC), finishReason: 'length' } as AiStreamResult);
      await started.done;
      expect(window.showWarningMessage.mock.calls[0][0]).toMatch(/cut off/);
      expect(t.inline.pending(asDoc(t.doc))).toBeNull();
    });

    it('keeps the last proposal when a refine fails', async () => {
      const t = setup({ answers: ['make it async', 'return 2'] });
      const started = await start();
      await answer(t.last(), ASYNC);
      await started.done;
      const r = { done: run(INLINE_EDIT_COMMANDS.inlineRefine) };
      await flush();
      t.last().resolve({ ok: false, error: { kind: 'timeout', message: 't' }, text: '' });
      await r.done;
      expect(t.inline.pending(asDoc(t.doc))).toMatchObject({
        phase: 'ready',
        rounds: 0,
        proposal: ASYNC.split('\n'),
      });
    });
  });
});

describe('inline edit beside per-hunk review', () => {
  it('keeps its lenses and highlights apart from the review of an agent turn', async () => {
    const base = lines('class A {', '  f() {', '    return 1;', '  }', '}', 'old');
    const end = lines('class A {', '  f() {', '    return 1;', '  }', '}', 'new');
    const send = vi.fn<BridgeSend>(async (msg: EditorBridgeRequest) => {
      if (msg.type === 'turns') return { ok: true, turns: [] };
      if (msg.type === 'turnFile') {
        return { ok: true, file: { kind: 'text', text: msg.at === 'end' ? end : base } };
      }
      return { ok: true };
    });
    mockState.fileSizes.set(`${FOLDER}/src/a.ts`, end.length);
    mockState.fileContents.set(`${FOLDER}/src/a.ts`, end);
    const ctx = {
      subscriptions: [] as Array<{ dispose(): unknown }>,
      workspaceState: memento(),
    } as unknown as vscode.ExtensionContext;
    const changes = registerAgentChanges(ctx, send, FOLDER);
    const review = registerHunkReview(ctx, { send, folder: FOLDER, changes });
    await flush();
    changes.onTurnChanges({
      turnId: 't1',
      startedAt: '2026-12-04T10:00:00.000Z',
      finishedAt: '2026-12-04T10:01:00.000Z',
      files: [{ path: 'src/a.ts', status: 'modified', additions: 1, deletions: 1 }],
      truncated: false,
    });
    const { stream, last } = fakeStream();
    const inline = registerInlineEdit(ctx, {
      stream,
      send,
      folder: FOLDER,
      ask: async () => 'make it async',
      renderMs: 0,
    });
    const doc = new MockTextDocument(`${FOLDER}/src/a.ts`, end);
    mockState.textDocuments.push(doc);
    const editor = mockEditor(doc);
    editor.selection = new Selection(new Position(1, 0), new Position(3, 3));
    mockState.visibleEditors.push(editor);
    mockState.activeTextEditor = editor;
    fireDocumentOpen(doc.uri.fsPath);
    await review.settle();

    const started = await start();
    await answer(last(), ASYNC);
    await started.done;

    const hunkLenses = (
      mockState.codeLensProviders
        .find((x) => !Array.isArray(x.selector))!
        .provider.provideCodeLenses(doc) as CodeLens[]
    ).map((l) => [l.range.start.line, l.command!.title]);
    expect(hunkLenses).toContainEqual([5, 'Accept']);
    expect(inlineLenses(doc)[0]).toBe('$(check) Accept edit (Ctrl+Enter)');
    // Separate decoration types: the review marks line 5, the edit strikes line 1.
    expect(removedLines(editor)).toEqual([1]);
    const reviewMarked = [...editor.decorations.entries()]
      .filter(([key]) => key !== typeKey((o) => o.textDecoration === 'line-through'))
      .flatMap(([, ranges]) => ranges.map(lineOf));
    expect(reviewMarked).toContain(5);

    // Accepting the edit leaves the review's hunk pending where it was.
    await run(INLINE_EDIT_COMMANDS.inlineAccept);
    await review.settle();
    expect(inline.pending(asDoc(doc))).toBeNull();
    expect(review.hunks('src/a.ts')!.pending.map((h) => h.start)).toEqual([5]);
    expect(doc.text).toBe(lines('class A {', ASYNC, '}', 'new'));
  });
});

describe('inline edit and the editor AI rules', () => {
  function guard(over: Partial<AiGuard> = {}): AiGuard {
    return {
      skipGitIgnored: () => true,
      ignored: async () => false,
      peekIgnored: () => false,
      blocked: () => false,
      waiting: () => false,
      allowedNow: () => true,
      providers: () => ({ completion: true, edit: true }),
      setProviders: () => {},
      refreshProviders: async () => {},
      onDidChange: () => ({ dispose() {} }),
      onDidChangeProviders: () => ({ dispose() {} }),
      ...over,
    };
  }

  it('refuses a file git ignores before asking for an instruction, and offers the setting', async () => {
    const ignored = vi.fn(async () => true);
    window.showWarningMessage.mockImplementationOnce(async () => 'Open setting' as never);
    const h = setup({ guard: guard({ ignored, peekIgnored: () => true }) });
    await run(INLINE_EDIT_COMMANDS.inlineEdit);
    await flush();
    expect(ignored).toHaveBeenCalledWith(h.doc.uri);
    expect(h.ask).not.toHaveBeenCalled();
    expect(h.stream).not.toHaveBeenCalled();
    expect(window.showWarningMessage).toHaveBeenCalledWith(
      'Agent Hub edit: git ignores this file, so it is not sent to a model. To allow it, turn off agentHub.ai.skipGitIgnored.',
      'Open setting',
    );
    expect(mockState.executed).toContainEqual({
      id: 'workbench.action.openSettings',
      args: ['agentHub.ai.skipGitIgnored'],
    });
  });

  it('edits a file git does not ignore', async () => {
    const h = setup({ guard: guard() });
    await start();
    expect(h.ask).toHaveBeenCalled();
    expect(h.stream).toHaveBeenCalledTimes(1);
  });

  it('refuses a refine once the file has become ignored', async () => {
    let ignoredNow = false;
    const h = setup({
      guard: guard({ ignored: async () => ignoredNow }),
      answers: ['make it async', 'and rename it'],
    });
    await start();
    await answer(h.last(), ASYNC);
    ignoredNow = true;
    await run(INLINE_EDIT_COMMANDS.inlineRefine);
    await flush();
    expect(h.stream).toHaveBeenCalledTimes(1);
    expect(h.inline.pending(asDoc(h.doc))?.phase).toBe('ready');
  });

  it('sends nothing when the file becomes ignored while the instruction is typed', async () => {
    let ignoredNow = false;
    const h = setup({ guard: guard({ ignored: async () => ignoredNow }) });
    h.ask.mockImplementationOnce(async () => {
      ignoredNow = true;
      return 'make it async';
    });
    await run(INLINE_EDIT_COMMANDS.inlineEdit);
    await flush();
    expect(h.ask).toHaveBeenCalled();
    expect(h.stream).not.toHaveBeenCalled();
    expect(h.inline.pending(asDoc(h.doc))).toBeNull();
    expect(h.doc.getText()).toBe(SOURCE);
  });

  it('says at once when no provider is set up for inline edit, before asking', async () => {
    window.showWarningMessage.mockImplementationOnce(async () => 'Open AI providers' as never);
    const h = setup({ guard: guard({ providers: () => ({ completion: true, edit: false }) }) });
    await run(INLINE_EDIT_COMMANDS.inlineEdit);
    await flush();
    expect(h.ask).not.toHaveBeenCalled();
    expect(h.stream).not.toHaveBeenCalled();
    expect(window.showWarningMessage).toHaveBeenCalledWith(
      'Agent Hub edit: no AI provider is set up for inline edit. Add a key in Settings, AI providers.',
      'Open AI providers',
    );
    expect(h.send).toHaveBeenCalledWith({ type: 'openAiProviders' });
  });
});
