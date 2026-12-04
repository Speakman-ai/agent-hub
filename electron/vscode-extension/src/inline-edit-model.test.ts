import { AI_LIMITS } from '../../code-mode-ai-protocol.js';
import {
  buildEditRequest,
  checkSelectionSize,
  commonIndent,
  editErrorText,
  editPreview,
  editSpan,
  INLINE_EDIT_LIMITS,
  outputBudget,
  parseEditAnswer,
  rememberInstruction,
  targetIndent,
  trimContext,
} from './inline-edit-model.js';

const sel = (sl: number, sc: number, el: number, ec: number) => ({
  start: { line: sl, character: sc },
  end: { line: el, character: ec },
  isEmpty: sl === el && sc === ec,
});

describe('editSpan', () => {
  const text = ['a', '', 'c', 'd'];
  const lineText = (l: number) => text[l];

  it('takes whole selected lines, not the line a selection ends at the start of', () => {
    expect(editSpan(sel(0, 1, 2, 1), lineText)).toEqual({
      startLine: 0,
      endLine: 2,
      generate: false,
    });
    expect(editSpan(sel(0, 0, 3, 0), lineText)).toEqual({
      startLine: 0,
      endLine: 2,
      generate: false,
    });
  });

  it('takes the cursor line with no selection, and generates on an empty line', () => {
    expect(editSpan(sel(2, 1, 2, 1), lineText)).toEqual({
      startLine: 2,
      endLine: 2,
      generate: false,
    });
    expect(editSpan(sel(1, 0, 1, 0), lineText)).toEqual({
      startLine: 1,
      endLine: 1,
      generate: true,
    });
  });
});

describe('indentation', () => {
  it('finds the shared indentation and the target for new code', () => {
    expect(commonIndent(['    a', '      b', '', '    c'])).toBe('    ');
    expect(commonIndent(['\tx', '\t\ty'])).toBe('\t');
    expect(targetIndent(['  if (x) {', '    y', '  }'], [], false)).toBe('  ');
    expect(targetIndent(['    '], ['x'], true)).toBe('    ');
    expect(targetIndent([''], ['function f() {', '  const a = 1;', ''], true)).toBe('  ');
  });
});

describe('buildEditRequest', () => {
  const input = {
    instruction: 'make it async',
    original: ['  function f() {', '    return 1;', '  }'],
    before: ['class A {'],
    after: ['}'],
    languageId: 'typescript',
    relPath: 'src/a.ts',
    generate: false,
  };

  it('sends the instruction, the lines, context, language and path with purpose edit', () => {
    const built = buildEditRequest(input);
    if (!built.ok) throw new Error(built.message);
    const req = built.value;
    expect(req.purpose).toBe('edit');
    expect(req.system).toMatch(/replacement for the selected lines only/);
    expect(req.system).toContain('<replacement>');
    expect(req.messages).toHaveLength(1);
    const prompt = req.messages![0].content;
    expect(prompt).toContain('File: src/a.ts (typescript)');
    expect(prompt).toContain('<before>\nclass A {\n</before>');
    expect(prompt).toContain('<selection>\n  function f() {\n    return 1;\n  }\n</selection>');
    expect(prompt).toContain('<after>\n}\n</after>');
    expect(prompt).toContain('Instruction: make it async');
    expect(req.maxOutputTokens).toBe(outputBudget(input.original));
  });

  it('sends earlier rounds as a conversation so the last proposal is the baseline', () => {
    const built = buildEditRequest({
      ...input,
      instruction: 'add a docstring',
      rounds: [
        {
          instruction: 'make it async',
          proposal: ['  async function f() {', '    return 1;', '  }'],
        },
        { instruction: 'return 2', proposal: ['  async function f() {', '    return 2;', '  }'] },
      ],
    });
    if (!built.ok) throw new Error(built.message);
    const m = built.value.messages!;
    expect(m.map((x) => x.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user']);
    expect(m[0].content).toContain('Instruction: make it async');
    expect(m[1].content).toBe(
      '<replacement>\n  async function f() {\n    return 1;\n  }\n</replacement>',
    );
    expect(m[2].content).toContain('return 2');
    expect(m[3].content).toContain('return 2;');
    expect(m[4].content).toContain('add a docstring');
  });

  it('uses the generate prompt on an empty line', () => {
    const built = buildEditRequest({ ...input, original: [''], generate: true });
    if (!built.ok) throw new Error(built.message);
    expect(built.value.system).toMatch(/marked an empty line/);
    expect(built.value.messages![0].content).toContain('The marked line:');
  });

  it('refuses a selection over the cap instead of truncating it', () => {
    const big = ['x'.repeat(INLINE_EDIT_LIMITS.maxSelectionChars + 1)];
    expect(checkSelectionSize(big)).toMatchObject({ ok: false });
    const built = buildEditRequest({ ...input, original: big });
    expect(built.ok).toBe(false);
    if (!built.ok) expect(built.message).toMatch(/Select fewer lines/);
  });

  it('refuses an empty or overlong instruction', () => {
    expect(buildEditRequest({ ...input, instruction: '  ' }).ok).toBe(false);
    expect(
      buildEditRequest({
        ...input,
        instruction: 'x'.repeat(INLINE_EDIT_LIMITS.maxInstructionChars + 1),
      }).ok,
    ).toBe(false);
  });

  it('caps context to the lines nearest the selection', () => {
    const many = Array.from({ length: 100 }, (_, i) => `line ${i}`);
    const before = trimContext(many, 'before');
    expect(before).toHaveLength(INLINE_EDIT_LIMITS.contextLines);
    expect(before[before.length - 1]).toBe('line 99');
    expect(trimContext(many, 'after')[0]).toBe('line 0');
    const wide = Array.from({ length: 10 }, (_, i) => `${i}`.repeat(2000));
    const kept = trimContext(wide, 'before');
    expect(kept.join('\n').length).toBeLessThanOrEqual(INLINE_EDIT_LIMITS.maxContextChars);
    expect(kept[kept.length - 1]).toBe(wide[9]);
  });

  it('keeps the output budget within the gateway limit', () => {
    expect(outputBudget(['x'])).toBe(2048);
    expect(outputBudget(['x'.repeat(INLINE_EDIT_LIMITS.maxSelectionChars)])).toBeLessThanOrEqual(
      AI_LIMITS.maxOutputTokens,
    );
  });
});

describe('parseEditAnswer', () => {
  it('reads between the replacement tags and drops commentary around them', () => {
    const raw =
      'Here is the updated code:\n<replacement>\nasync function f() {\n  return 1;\n}\n</replacement>\nThis makes it async.';
    expect(parseEditAnswer(raw, { indent: '' })).toEqual([
      'async function f() {',
      '  return 1;',
      '}',
    ]);
  });

  it('takes a tagged payload literally: fences, indentation and blank lines stay', () => {
    // Generating a fenced example on an empty Markdown line.
    expect(
      parseEditAnswer('<replacement>\n```sh\nnpm start\n```\n</replacement>', {
        indent: '',
        generate: true,
        original: [''],
      }),
    ).toEqual(['```sh', 'npm start', '```']);
    // A fence of another length than the selection's, changed on purpose.
    expect(
      parseEditAnswer('<replacement>\n````sh\nnpm test\n````\n</replacement>', {
        indent: '',
        original: ['```sh', 'npm start', '```'],
      }),
    ).toEqual(['````sh', 'npm test', '````']);
    expect(
      parseEditAnswer('<replacement>\n\nx\n</replacement>', {
        indent: '    ',
        original: ['    y'],
      }),
    ).toEqual(['', 'x']);
  });

  it('keeps every fence between the tags that is part of the code', () => {
    const markdown = '## Usage\n\n```sh\nnpm start\n```\n\nThen open the app.';
    expect(parseEditAnswer(`<replacement>\n${markdown}\n</replacement>`, { indent: '' })).toEqual(
      markdown.split('\n'),
    );
    const block = '```sh\nnpm test\n```';
    expect(
      parseEditAnswer(`<replacement>\n${block}\n</replacement>`, {
        indent: '',
        original: ['```sh', 'npm start', '```'],
      }),
    ).toEqual(block.split('\n'));
  });

  it('streams between the tags', () => {
    expect(parseEditAnswer('<replacement>\na();\nb', { indent: '', partial: true })).toEqual([
      'a();',
    ]);
    expect(parseEditAnswer('<replace', { indent: '', partial: true })).toEqual([]);
  });

  it('untagged, keeps blank edge lines only where the selection has them', () => {
    expect(parseEditAnswer('a\n\n', { indent: '', original: ['b', ''] })).toEqual(['a', '']);
    expect(parseEditAnswer('a\n\n', { indent: '', original: ['b'] })).toEqual(['a']);
  });

  it('drops a fence around the whole answer when the model skipped the tags', () => {
    expect(parseEditAnswer('```ts\nasync function f() {}\n```', { indent: '' })).toEqual([
      'async function f() {}',
    ]);
    expect(parseEditAnswer('~~~\na\n~~~', { indent: '' })).toEqual(['a']);
  });

  it('drops a longer answer fence around a fenced selection, keeping the selection fence', () => {
    const answer = '````md\n```sh\nnpm test\n```\n````';
    expect(
      parseEditAnswer(answer, { indent: '', original: ['```sh', 'npm start', '```'] }),
    ).toEqual(['```sh', 'npm test', '```']);
  });

  it('takes an unfenced answer whole, trimming blank edges and CR LF', () => {
    expect(parseEditAnswer('\n\na\r\n  b\r\n\n', { indent: '' })).toEqual(['a', '  b']);
  });

  it('moves the answer to the selection indentation', () => {
    expect(parseEditAnswer('if (x) {\n  y();\n}\n', { indent: '    ' })).toEqual([
      '    if (x) {',
      '      y();',
      '    }',
    ]);
    expect(parseEditAnswer('\t\ta\n\t\t\tb', { indent: '\t' })).toEqual(['\ta', '\t\tb']);
    expect(parseEditAnswer('  a\n\n  b', { indent: '  ' })).toEqual(['  a', '', '  b']);
  });

  it('reads a streaming answer: no unfinished last line, an open fence runs to the end', () => {
    expect(parseEditAnswer('``', { indent: '', partial: true })).toEqual([]);
    expect(parseEditAnswer('```ts\nconst a', { indent: '', partial: true })).toEqual([]);
    expect(parseEditAnswer('```ts\nconst a = 1;\nconst b', { indent: '', partial: true })).toEqual([
      'const a = 1;',
    ]);
    expect(parseEditAnswer('a\nb\n', { indent: '', partial: true })).toEqual(['a', 'b']);
  });

  it('keeps the indentation a generated function body needs', () => {
    // An unindented empty line right after `def f():`.
    const indent = targetIndent([''], ['def f():'], true);
    expect(indent).toBe('');
    expect(parseEditAnswer('    return 1\n', { indent, generate: true })).toEqual(['    return 1']);
    // Too shallow for the line is still raised to it.
    expect(parseEditAnswer('x = 1', { indent: '  ', generate: true })).toEqual(['  x = 1']);
  });

  it('keeps fences inside raw Markdown and inside code', () => {
    const markdown = '## Usage\n\nRun it:\n\n```sh\nnpm start\n```\n\nThen open the app.';
    expect(parseEditAnswer(markdown, { indent: '' })).toEqual(markdown.split('\n'));
    const template = 'const doc = `\n```js\nrun();\n```\n`;';
    expect(parseEditAnswer(template, { indent: '' })).toEqual(template.split('\n'));
    // Wrapped in an outer fence, only the wrapper goes.
    expect(parseEditAnswer('````md\n' + markdown + '\n````', { indent: '' })).toEqual(
      markdown.split('\n'),
    );
    // A selection that is itself a fenced block keeps its fences.
    const block = '```sh\nnpm test\n```';
    expect(parseEditAnswer(block, { indent: '', original: ['```sh', 'npm start', '```'] })).toEqual(
      block.split('\n'),
    );
  });

  it('keeps a leading blank line when the selection starts with one', () => {
    expect(parseEditAnswer('\na', { indent: '', keepLeadingBlank: true })).toEqual(['', 'a']);
  });
});

describe('editPreview', () => {
  const original = ['a', 'b', 'c', 'd'];

  it('marks removed and added lines as a unified diff', () => {
    const p = editPreview(original, ['a', 'B', 'c', 'd', 'e'], false);
    expect(p.text).toBe([' a', '-b', '+B', ' c', ' d', '+e'].join('\n'));
    expect(p.removed).toEqual([1]);
    expect(p).toMatchObject({ added: 2, deleted: 1 });
  });

  it('does not count lines not streamed yet as removed', () => {
    const p = editPreview(original, ['a', 'B', 'c'], true);
    expect(p.removed).toEqual([1]);
    expect(p.text).toBe([' a', '-b', '+B', ' c'].join('\n'));
    // B may still be followed by b: nothing after the last match counts as removed yet.
    expect(editPreview(original, ['a', 'B'], true).removed).toEqual([]);
    expect(editPreview(original, ['a', 'b'], true).removed).toEqual([]);
    expect(editPreview(original, ['a'], false).removed).toEqual([1, 2, 3]);
  });

  it('folds long unchanged runs', () => {
    const long = Array.from({ length: 30 }, (_, i) => `l${i}`);
    const changed = [...long];
    changed[15] = 'X';
    const p = editPreview(long, changed, false);
    expect(p.text).toContain('@@ 12 unchanged lines @@');
    expect(p.text).toContain('@@ 11 unchanged lines @@');
    expect(p.text).toContain('-l15\n+X');
  });
});

describe('editErrorText', () => {
  it('says nothing for a cancel and offers settings where a key or model is the problem', () => {
    expect(editErrorText({ kind: 'cancelled', message: '' })).toBeNull();
    for (const kind of ['no_provider', 'bad_key', 'no_access', 'storage_unavailable'] as const) {
      expect(editErrorText({ kind, message: 'm' })?.openSettings).toBe(true);
    }
    expect(editErrorText({ kind: 'rate_limited', message: '', retryAfterSeconds: 20 })).toEqual({
      message: 'The provider is rate limiting requests. Try again in 20 s.',
      openSettings: false,
    });
    expect(editErrorText({ kind: 'context_too_long', message: '' })?.message).toMatch(
      /Select fewer lines/,
    );
    expect(editErrorText({ kind: 'timeout', message: '' })?.message).toMatch(/in time/);
  });
});

describe('rememberInstruction', () => {
  it('puts the newest first without repeats, within the cap', () => {
    let h: string[] = [];
    for (let i = 0; i < 30; i++) h = rememberInstruction(h, `i${i}`);
    expect(h).toHaveLength(INLINE_EDIT_LIMITS.maxHistory);
    expect(rememberInstruction(['a', 'b'], 'b')).toEqual(['b', 'a']);
    expect(rememberInstruction(['a'], '  ')).toEqual(['a']);
  });
});
