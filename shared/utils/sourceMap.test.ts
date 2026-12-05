import { describe, expect, it } from 'vitest';
import {
  decodeDataUrl,
  decodeMappings,
  isLibraryPath,
  parseSourceMap,
  resolveSourceMapUrl,
  resolveSourceUrl,
  sourceToWorktreeCandidates,
} from './sourceMap.js';

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function vlq(n: number): string {
  let v = n < 0 ? (-n << 1) | 1 : n << 1;
  let out = '';
  do {
    let digit = v & 31;
    v >>>= 5;
    if (v > 0) digit |= 32;
    out += B64[digit];
  } while (v > 0);
  return out;
}

/** Encode absolute segments [genCol, src, line, col] per generated line. */
function encode(lines: Array<Array<[number, number, number, number] | [number]>>): string {
  let src = 0;
  let line = 0;
  let col = 0;
  return lines
    .map((segs) => {
      let gen = 0;
      return segs
        .map((s) => {
          let out = vlq(s[0] - gen);
          gen = s[0];
          if (s.length === 4) {
            out += vlq(s[1] - src) + vlq(s[2] - line) + vlq(s[3] - col);
            src = s[1];
            line = s[2];
            col = s[3];
          }
          return out;
        })
        .join(',');
    })
    .join(';');
}

describe('decodeMappings', () => {
  it('decodes relative fields across segments and lines', () => {
    const m = encode([
      [
        [0, 0, 0, 0],
        [4, 0, 0, 6],
      ],
      [],
      [[2, 1, 10, 3], [9]],
    ]);
    const { lines } = decodeMappings(m);
    expect(lines[0]).toEqual([0, 0, 0, 0, 4, 0, 0, 6]);
    expect(lines[1]).toEqual([]);
    expect(lines[2]).toEqual([2, 1, 10, 3, 9, -1, 0, 0]);
  });

  it('rejects bad characters', () => {
    expect(() => decodeMappings('AA!A')).toThrow(/invalid character/);
  });
});

describe('parseSourceMap', () => {
  const mappings = encode([
    [[0, 0, 0, 0]], // gen 0 -> a.ts:0
    [
      [0, 0, 2, 0],
      [10, 0, 2, 8],
    ], // gen 1 -> a.ts:2 (line 1 of a.ts has no code)
    [[0, 1, 5, 4]], // gen 2 -> b.ts:5
    [[4, 0, 4, 2]], // gen 3 -> a.ts:4
  ]);
  const raw = {
    version: 3,
    sourceRoot: '',
    sources: ['../src/a.ts', '../src/b.ts'],
    names: [],
    mappings,
  };

  it('maps generated to original, by the segment at or before the column', () => {
    const r = parseSourceMap(JSON.stringify(raw), {
      mapUrl: 'http://localhost:3000/assets/app.js.map',
      scriptUrl: 'http://localhost:3000/assets/app.js',
    });
    if (!r.ok) throw new Error(r.error);
    expect(r.map.sources).toEqual([
      'http://localhost:3000/src/a.ts',
      'http://localhost:3000/src/b.ts',
    ]);
    expect(r.map.originalFor(1, 12)).toMatchObject({ sourceIndex: 0, line: 2, column: 8 });
    expect(r.map.originalFor(1, 5)).toMatchObject({ line: 2, column: 0 });
    expect(r.map.originalFor(2, 0)).toMatchObject({ sourceIndex: 1, line: 5 });
    expect(r.map.originalFor(3, 1)).toBeNull();
    expect(r.map.originalFor(99, 0)).toBeNull();
  });

  it('maps original to generated, snapping forward from a line with no code', () => {
    const r = parseSourceMap(raw, { mapUrl: 'http://h/x.map', scriptUrl: 'http://h/x.js' });
    if (!r.ok) throw new Error(r.error);
    expect(r.map.generatedFor(0, 2)).toEqual({ line: 1, column: 0, originalLine: 2 });
    expect(r.map.generatedFor(0, 1)).toEqual({ line: 1, column: 0, originalLine: 2 });
    expect(r.map.generatedFor(0, 2, 5)).toEqual({ line: 1, column: 10, originalLine: 2 });
    expect(r.map.generatedFor(1, 5)).toEqual({ line: 2, column: 0, originalLine: 5 });
    expect(r.map.generatedFor(0, 40)).toBeNull();
    expect(r.map.generatedFor(0, 3, undefined, 0)).toBeNull();
  });

  it('resolves sources of an inline map against the script URL', () => {
    const inline = `data:application/json;base64,${btoa(JSON.stringify(raw))}`;
    const text = decodeDataUrl(inline);
    expect(text).not.toBeNull();
    const r = parseSourceMap(text!, { mapUrl: inline, scriptUrl: 'http://localhost:5173/x/y.js' });
    if (!r.ok) throw new Error(r.error);
    expect(r.map.sources[0]).toBe('http://localhost:5173/src/a.ts');
  });

  it('flattens index maps (sections) with line and column offsets', () => {
    const sec = (src: string) => ({
      version: 3,
      sources: [src],
      names: [],
      mappings: encode([[[0, 0, 0, 0]], [[2, 0, 3, 0]]]),
    });
    const r = parseSourceMap(
      {
        version: 3,
        sections: [
          { offset: { line: 0, column: 0 }, map: sec('one.ts') },
          { offset: { line: 10, column: 5 }, map: sec('two.ts') },
        ],
      },
      { mapUrl: 'http://h/b.js.map', scriptUrl: 'http://h/b.js' },
    );
    if (!r.ok) throw new Error(r.error);
    expect(r.map.originalFor(10, 5)).toMatchObject({ source: 'http://h/two.ts', line: 0 });
    expect(r.map.originalFor(10, 4)).toBeNull();
    expect(r.map.originalFor(11, 2)).toMatchObject({ source: 'http://h/two.ts', line: 3 });
    expect(r.map.generatedFor(r.map.sourceIndexOf('http://h/two.ts'), 3)).toEqual({
      line: 11,
      column: 2,
      originalLine: 3,
    });
  });

  it('reads ignoreList and x_google_ignoreList', () => {
    const r = parseSourceMap(
      { ...raw, x_google_ignoreList: [1] },
      { mapUrl: 'http://h/m.map', scriptUrl: null },
    );
    if (!r.ok) throw new Error(r.error);
    expect(r.map.ignored).toEqual([false, true]);
  });

  it('keeps webpack:// sources as given and applies sourceRoot', () => {
    expect(resolveSourceUrl('./src/a.ts', undefined, 'http://h/m.map', null)).toBe(
      'http://h/src/a.ts',
    );
    expect(resolveSourceUrl('webpack://app/./src/a.ts', undefined, 'http://h/m.map', null)).toBe(
      'webpack://app/./src/a.ts',
    );
    expect(resolveSourceUrl('a.ts', 'webpack://app/src', 'http://h/m.map', null)).toBe(
      'webpack://app/src/a.ts',
    );
    expect(resolveSourceUrl('a.ts', '/root/', 'http://h/x/m.map', null)).toBe('http://h/root/a.ts');
  });

  it('fails cleanly on garbage and unsupported versions', () => {
    expect(parseSourceMap('nope', { mapUrl: null, scriptUrl: null }).ok).toBe(false);
    expect(
      parseSourceMap({ version: 2, sources: [], mappings: '' }, { mapUrl: null, scriptUrl: null })
        .ok,
    ).toBe(false);
  });
});

describe('resolveSourceMapUrl', () => {
  it('resolves relative to the script and keeps data URLs', () => {
    expect(resolveSourceMapUrl('app.js.map', 'http://h/assets/app.js')).toBe(
      'http://h/assets/app.js.map',
    );
    expect(resolveSourceMapUrl('data:application/json,{}', 'http://h/a.js')).toBe(
      'data:application/json,{}',
    );
    expect(resolveSourceMapUrl('', 'http://h/a.js')).toBeNull();
  });
});

describe('sourceToWorktreeCandidates', () => {
  it('handles webpack, Vite, file and plain sources', () => {
    expect(sourceToWorktreeCandidates('webpack://my-app/./src/App.tsx?abc')).toEqual([
      { kind: 'relative', path: 'src/App.tsx' },
    ]);
    expect(sourceToWorktreeCandidates('webpack:///./src/App.tsx')).toEqual([
      { kind: 'relative', path: 'src/App.tsx' },
    ]);
    expect(sourceToWorktreeCandidates('webpack:///home/u/app/src/a.ts')).toEqual([
      { kind: 'absolute', path: '/home/u/app/src/a.ts' },
      { kind: 'relative', path: 'home/u/app/src/a.ts' },
    ]);
    expect(sourceToWorktreeCandidates('webpack://app/webpack/bootstrap')).toEqual([]);
    expect(sourceToWorktreeCandidates('http://localhost:5173/src/main.ts?t=123')).toEqual([
      { kind: 'relative', path: 'src/main.ts' },
    ]);
    expect(sourceToWorktreeCandidates('http://localhost:5173/@fs/Users/me/lib/x.ts')).toEqual([
      { kind: 'absolute', path: '/Users/me/lib/x.ts' },
    ]);
    expect(sourceToWorktreeCandidates('http://localhost:5173/@fs/C:/me/x.ts')).toEqual([
      { kind: 'absolute', path: 'C:/me/x.ts' },
    ]);
    expect(sourceToWorktreeCandidates('http://localhost:5173/@vite/client')).toEqual([]);
    expect(sourceToWorktreeCandidates('file:///home/u/app/src/a%20b.ts')).toEqual([
      { kind: 'absolute', path: '/home/u/app/src/a b.ts' },
    ]);
    expect(sourceToWorktreeCandidates('src/../x.ts')).toEqual([]);
    expect(sourceToWorktreeCandidates('chrome-extension://abc/x.js')).toEqual([]);
  });

  it('tells library code by path', () => {
    expect(isLibraryPath('node_modules/react/index.js')).toBe(true);
    expect(isLibraryPath('http://h/node_modules/.vite/deps/react.js')).toBe(true);
    expect(isLibraryPath('src/app.ts')).toBe(false);
  });
});

describe('libraryRanges', () => {
  it('lists the positions where code switches between library and user sources', () => {
    const r = parseSourceMap(
      {
        version: 3,
        sources: ['node_modules/lib.js', 'src/app.ts'],
        mappings: encode([
          [
            [0, 0, 0, 0],
            [5, 0, 1, 0],
          ],
          [[0, 1, 0, 0]],
          [[3], [6, 0, 2, 0]],
        ]),
      },
      { mapUrl: 'http://h/m.map', scriptUrl: null },
    );
    if (!r.ok) throw new Error(r.error);
    expect(r.map.libraryRanges((i) => i === 0)).toEqual([
      { line: 0, column: 0 },
      { line: 1, column: 0 },
      { line: 2, column: 6 },
    ]);
    expect(r.map.libraryRanges(() => false)).toEqual([]);
  });
});

describe('bounded work for hostile maps', () => {
  const opts = { mapUrl: 'http://h/m.map', scriptUrl: null };
  it('refuses a section offset far down the file without allocating it', () => {
    const started = Date.now();
    const r = parseSourceMap(
      {
        version: 3,
        sections: [
          {
            offset: { line: 4_000_000_000, column: 0 },
            map: { version: 3, sources: ['a.ts'], mappings: 'AAAA' },
          },
        ],
      },
      opts,
    );
    expect(r.ok).toBe(false);
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('refuses non-integer and negative offsets', () => {
    for (const offset of [
      { line: 1.5, column: 0 },
      { line: -1, column: 0 },
      { line: 0, column: 1e12 },
    ]) {
      const r = parseSourceMap(
        {
          version: 3,
          sections: [{ offset, map: { version: 3, sources: ['a.ts'], mappings: 'AAAA' } }],
        },
        opts,
      );
      expect(r.ok).toBe(false);
    }
  });

  it('refuses maps with too many lines or mappings', () => {
    expect(
      parseSourceMap({ version: 3, sources: ['a.ts'], mappings: ';'.repeat(2_100_000) }, opts).ok,
    ).toBe(false);
    expect(
      parseSourceMap({ version: 3, sources: ['a.ts'], mappings: 'AAAA,'.repeat(2_100_000) }, opts)
        .ok,
    ).toBe(false);
  });
});

describe('many distinct sources', () => {
  const opts = { mapUrl: 'http://h/m.map', scriptUrl: null };
  const many = (n: number) => ({
    version: 3,
    sources: Array.from({ length: n }, (_, i) => `src/file${i}.ts`),
    mappings: 'AAAA',
  });

  it('parses up to the source cap in linear time', async () => {
    const { SOURCE_MAP_MAX_SOURCES } = await import('./sourceMap.js');
    const started = Date.now();
    const r = parseSourceMap(many(SOURCE_MAP_MAX_SOURCES), opts);
    expect(r.ok).toBe(true);
    // Quadratic dedup took seconds at this size; linear is well under one.
    expect(Date.now() - started).toBeLessThan(1500);
    if (r.ok) expect(r.map.sourceIndexOf('http://h/src/file19999.ts')).toBe(19_999);
  });

  it('refuses a map listing more sources than the cap, before doing per-source work', () => {
    const started = Date.now();
    expect(parseSourceMap(many(80_000), opts).ok).toBe(false);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('still shares one entry for a source listed twice', () => {
    const r = parseSourceMap(
      { version: 3, sources: ['a.ts', 'b.ts', 'a.ts'], mappings: 'AAAA' },
      opts,
    );
    if (!r.ok) throw new Error(r.error);
    expect(r.map.sources).toEqual(['http://h/a.ts', 'http://h/b.ts']);
  });
});
