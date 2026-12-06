import { describe, expect, it, vi } from 'vitest';
import {
  codeModeRefSearchApi,
  codeViewRefSearchApi,
  codeRefDisplay,
  codeRefFromItem,
  encodeComposerCodeRefs,
  formatCodeRefToken,
  hasCodeRefs,
  splitCodeRefs,
} from './codeRefs';

const SYMBOL = {
  kind: 'symbol' as const,
  name: 'render',
  path: 'src/view.ts',
  startLine: 120,
  endLine: 164,
};

describe('code reference tokens', () => {
  it('sends a file as its path and a symbol as path and line range, in inline code', () => {
    expect(formatCodeRefToken({ path: 'src/app.ts' })).toBe('`src/app.ts`');
    expect(formatCodeRefToken(codeRefFromItem(SYMBOL))).toBe('`src/view.ts:120-164`');
    expect(formatCodeRefToken({ path: 'a.ts', startLine: 7, endLine: 7 })).toBe('`a.ts:7`');
  });

  it('fences past backticks in a path', () => {
    expect(formatCodeRefToken({ path: 'odd`name.ts' })).toBe('``odd`name.ts``');
  });

  it('shows a short tag in the composer', () => {
    expect(codeRefDisplay({ path: 'src/app.ts' })).toBe('@app.ts');
    expect(codeRefDisplay(codeRefFromItem(SYMBOL))).toBe('@render');
    expect(codeRefDisplay({ path: 'src/a.ts', startLine: 3, endLine: 9 })).toBe('@a.ts:3-9');
    expect(codeRefDisplay({ path: 'my dir/a b.ts' })).toBe('@a_b.ts');
  });
});

describe('encodeComposerCodeRefs', () => {
  it('swaps tags for tokens and shifts # mentions after them', () => {
    const text = 'Look at @render near #WEB-1 and @app.ts';
    const codeRefs = [
      { display: '@render', token: '`src/view.ts:120-164`', at: 8 },
      { display: '@app.ts', token: '`src/app.ts`', at: 32 },
    ];
    const mentions = [{ display: '#WEB-1', token: '@[WEB-1](card:c1)', at: 21 }];
    const out = encodeComposerCodeRefs(text, codeRefs, mentions);
    expect(out.text).toBe('Look at `src/view.ts:120-164` near #WEB-1 and `src/app.ts`');
    expect(out.text.slice(out.mentions[0].at, out.mentions[0].at + 6)).toBe('#WEB-1');
  });

  it('leaves a tag the user edited as plain text', () => {
    const out = encodeComposerCodeRefs(
      'see @rend',
      [{ display: '@render', token: '`src/view.ts:1`', at: 4 }],
      [],
    );
    expect(out.text).toBe('see @rend');
  });

  it('never puts an absolute path in the message for picked items', () => {
    const out = encodeComposerCodeRefs(
      '@app.ts',
      [{ display: '@app.ts', token: formatCodeRefToken({ path: 'src/app.ts' }), at: 0 }],
      [],
    );
    expect(out.text).not.toMatch(/`\//);
  });
});

describe('splitCodeRefs', () => {
  it('finds inline-code file references in plain text', () => {
    expect(splitCodeRefs('Fix `src/view.ts:120-164` and run `npm test`')).toEqual([
      { kind: 'text', text: 'Fix ' },
      {
        kind: 'ref',
        raw: '`src/view.ts:120-164`',
        location: 'src/view.ts:120-164',
        ref: { path: 'src/view.ts', line: 120 },
      },
      { kind: 'text', text: ' and run `npm test`' },
    ]);
    expect(hasCodeRefs('no refs here `npm test`')).toBe(false);
    expect(hasCodeRefs('`README.md`')).toBe(true);
  });
});

describe('format and split round trip', () => {
  it.each([
    [{ path: 'src/a.ts' }, 'src/a.ts', undefined],
    [{ path: 'src/view.ts', startLine: 120, endLine: 164 }, 'src/view.ts', 120],
    [{ path: 'src/a.ts`b.ts' }, 'src/a.ts`b.ts', undefined],
    [{ path: 'src/a``b.ts', startLine: 3, endLine: 9 }, 'src/a``b.ts', 3],
    [{ path: '`lead.ts' }, '`lead.ts', undefined],
  ])('splits %j back into one chip for its whole path', (ref, path, line) => {
    const token = formatCodeRefToken(ref);
    const segments = splitCodeRefs(`see ${token} now`);
    expect(segments).toHaveLength(3);
    expect(segments[1]).toMatchObject({ kind: 'ref', raw: token, ref: { path } });
    expect((segments[1] as { ref: { line?: number } }).ref.line).toBe(line);
  });

  it('does not start a span inside a longer delimiter', () => {
    const segments = splitCodeRefs('x ``src/a.ts`b.ts`` y');
    expect(segments.filter((s) => s.kind === 'ref')).toHaveLength(1);
    expect(segments[1]).toMatchObject({ ref: { path: 'src/a.ts`b.ts' } });
  });

  it('leaves an unmatched backtick run as text', () => {
    expect(splitCodeRefs('a `` b `src/c.ts`').map((s) => s.kind)).toEqual(['text', 'ref']);
  });
});

describe('codeModeRefSearchApi', () => {
  it('is null unless the desktop panel exposes the search', () => {
    expect(codeModeRefSearchApi()).toBeNull();
    window.electronAPI = { codeMode: { openFile: async () => ({ ok: true }) } } as never;
    expect(codeModeRefSearchApi()).toBeNull();
    window.electronAPI = {
      codeMode: { searchRefs: async () => ({}), activeEditorRef: async () => ({}) },
    } as never;
    expect(codeModeRefSearchApi()).not.toBeNull();
    delete window.electronAPI;
  });
});

describe('codeViewRefSearchApi', () => {
  const session = { hubUrl: 'https://hub.test', projectId: 'p', sessionId: 's1' };
  it('binds both requests to the composer session', async () => {
    const result = { items: [], active: null, symbols: false };
    const api = {
      searchRefs: vi.fn().mockResolvedValue(result),
      activeEditorRef: vi.fn().mockResolvedValue(result),
    };
    const bound = codeViewRefSearchApi(api, session)!;
    expect(await bound.searchRefs({ query: 'render', kind: 'symbol', limit: 5 })).toBe(result);
    expect(api.searchRefs).toHaveBeenCalledWith({
      ...session,
      query: 'render',
      kind: 'symbol',
      limit: 5,
    });
    expect(await bound.activeEditorRef()).toBe(result);
    expect(api.activeEditorRef).toHaveBeenCalledWith(session);
  });
  it('requires both methods and a session, keeping older apps unchanged', () => {
    expect(codeViewRefSearchApi(null, session)).toBeNull();
    expect(codeViewRefSearchApi({}, session)).toBeNull();
    expect(codeViewRefSearchApi({ searchRefs: vi.fn() }, session)).toBeNull();
    expect(codeViewRefSearchApi({ activeEditorRef: vi.fn() }, session)).toBeNull();
    expect(
      codeViewRefSearchApi({ searchRefs: vi.fn(), activeEditorRef: vi.fn() }, null),
    ).toBeNull();
  });
});
