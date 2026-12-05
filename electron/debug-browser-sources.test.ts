import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearSourceMapCache,
  createSourceResolver,
  SOURCE_MAP_RETRY_MS,
} from './debug-browser-sources.js';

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
/** Absolute segments [genCol, src, line, col] per generated line. */
export function encodeMappings(lines: Array<Array<[number, number, number, number]>>): string {
  let src = 0;
  let line = 0;
  let col = 0;
  return lines
    .map((segs) => {
      let gen = 0;
      return segs
        .map((s) => {
          const out = vlq(s[0] - gen) + vlq(s[1] - src) + vlq(s[2] - line) + vlq(s[3] - col);
          gen = s[0];
          src = s[1];
          line = s[2];
          col = s[3];
          return out;
        })
        .join(',');
    })
    .join(';');
}

const inline = (map: object) =>
  `data:application/json;base64,${Buffer.from(JSON.stringify(map)).toString('base64')}`;

/** A worktree holding these files (relative paths). */
function resolver(files: string[], maps: Record<string, string> = {}) {
  const loadMap = vi.fn(async (url: string) => maps[url] ?? null);
  const r = createSourceResolver({
    loadMap,
    resolveInWorktree: async (c) => {
      const rel =
        c.kind === 'absolute'
          ? c.path.startsWith('/work/')
            ? c.path.slice('/work/'.length)
            : null
          : c.path;
      return rel && files.includes(rel) ? rel : null;
    },
  });
  return { r, loadMap };
}

let n = 0;
function script(over: Record<string, unknown>) {
  n++;
  return {
    scriptId: String(n),
    url: '',
    sourceMapURL: '',
    hash: `h${n}`,
    startLine: 0,
    startColumn: 0,
    executionContextId: 1,
    ...over,
  };
}

beforeEach(() => clearSourceMapCache());

describe('source resolver', () => {
  it('maps a Vite module with an inline map both ways, to worktree paths', async () => {
    const { r } = resolver(['src/App.tsx']);
    const s = r.addScript(
      script({
        url: 'http://localhost:5173/src/App.tsx?t=1',
        sourceMapURL: inline({
          version: 3,
          sources: ['/src/App.tsx'],
          mappings: encodeMappings([[[0, 0, 0, 0]], [[2, 0, 4, 2]]]),
        }),
      }),
    );
    expect(await r.originalLocation(s.scriptId, 1, 5)).toMatchObject({
      path: 'src/App.tsx',
      line: 4,
      column: 2,
      library: false,
    });
    const g = await r.generatedLocations('src/App.tsx', 4);
    expect(g.map((x) => [x.script.scriptId, x.line, x.column])).toEqual([[s.scriptId, 1, 2]]);
    // A line with no code snaps forward.
    expect((await r.generatedLocations('src/App.tsx', 2))[0]).toMatchObject({
      line: 1,
      originalLine: 4,
    });
  });

  it('keeps a failed map load only for the retry window, here and in the shared cache', async () => {
    const mapUrl = 'http://localhost:3000/static/js/main.js.map';
    const maps: Record<string, string> = {};
    let t = 0;
    const loadMap = vi.fn(async (url: string) => maps[url] ?? null);
    const resolverWithClock = () =>
      createSourceResolver({
        loadMap,
        resolveInWorktree: async (c) => (c.kind === 'relative' ? c.path : null),
        now: () => t,
      });
    const info = script({
      url: 'http://localhost:3000/static/js/main.js',
      sourceMapURL: 'main.js.map',
      hash: 'same-content',
    });
    const r = resolverWithClock();
    const s = r.addScript(info);
    expect(await r.mapOf(s.scriptId)).toBeNull();
    maps[mapUrl] = JSON.stringify({
      version: 3,
      sources: ['webpack://app/./src/index.js'],
      mappings: encodeMappings([[[0, 0, 0, 0]]]),
    });
    expect(await r.mapOf(s.scriptId)).toBeNull();
    // Another tab with the same script shares the cache: also a miss until the window passes.
    expect(
      await resolverWithClock().mapOf(resolverWithClock().addScript(info).scriptId),
    ).toBeNull();
    expect(loadMap).toHaveBeenCalledTimes(1);
    t += SOURCE_MAP_RETRY_MS;
    expect((await r.mapOf(s.scriptId))?.paths).toEqual(['src/index.js']);
    expect(loadMap).toHaveBeenCalledTimes(2);
    // A map that loaded stays cached.
    t += SOURCE_MAP_RETRY_MS * 10;
    await r.mapOf(s.scriptId);
    expect(loadMap).toHaveBeenCalledTimes(2);
  });

  it('loads a separate map through the page and resolves webpack:// sources', async () => {
    const mapUrl = 'http://localhost:3000/static/js/main.js.map';
    const { r, loadMap } = resolver(['src/index.js'], {
      [mapUrl]: JSON.stringify({
        version: 3,
        sources: ['webpack://app/./src/index.js', 'webpack://app/./node_modules/react/index.js'],
        mappings: encodeMappings([[[0, 1, 0, 0]], [[0, 0, 9, 0]]]),
      }),
    });
    const s = r.addScript(
      script({ url: 'http://localhost:3000/static/js/main.js', sourceMapURL: 'main.js.map' }),
    );
    expect(await r.originalLocation(s.scriptId, 1, 0)).toMatchObject({
      path: 'src/index.js',
      line: 9,
    });
    expect(await r.originalLocation(s.scriptId, 0, 0)).toMatchObject({
      path: null,
      url: 'webpack://app/./node_modules/react/index.js',
      library: true,
    });
    expect(loadMap).toHaveBeenCalledWith(mapUrl, expect.any(Number));
    // The bundle mixes both: library ranges, not the whole script.
    expect(await r.libraryStatus(s.scriptId)).toEqual({
      all: false,
      ranges: [
        { line: 0, column: 0 },
        { line: 1, column: 0 },
      ],
    });
  });

  it('keeps sources outside the folder as URLs and calls such scripts library code', async () => {
    const { r } = resolver([]);
    const s = r.addScript(
      script({
        url: 'http://localhost:5173/@fs/home/me/other/lib.ts',
        sourceMapURL: inline({
          version: 3,
          sources: ['lib.ts'],
          mappings: encodeMappings([[[0, 0, 0, 0]]]),
        }),
      }),
    );
    expect(await r.originalLocation(s.scriptId, 0, 0)).toMatchObject({
      path: null,
      url: 'http://localhost:5173/@fs/home/me/other/lib.ts',
      library: true,
    });
    expect((await r.libraryStatus(s.scriptId)).all).toBe(true);
  });

  it('resolves absolute /@fs/ paths that are inside the folder', async () => {
    const { r } = resolver(['packages/ui/button.ts']);
    const s = r.addScript(
      script({
        url: 'http://localhost:5173/@fs/work/packages/ui/button.ts',
        sourceMapURL: inline({
          version: 3,
          sources: ['/@fs/work/packages/ui/button.ts'],
          mappings: encodeMappings([[[0, 0, 3, 0]]]),
        }),
      }),
    );
    expect(await r.originalLocation(s.scriptId, 0, 0)).toMatchObject({
      path: 'packages/ui/button.ts',
      line: 3,
    });
  });

  it('maps a script with no map line for line when its URL is a worktree file', async () => {
    const { r } = resolver(['public/app.js']);
    const s = r.addScript(script({ url: 'http://127.0.0.1:8080/public/app.js' }));
    expect(await r.originalLocation(s.scriptId, 7, 2)).toMatchObject({
      path: 'public/app.js',
      line: 7,
      column: 2,
    });
    expect((await r.generatedLocations('public/app.js', 7)).map((g) => g.line)).toEqual([7]);
    const cdn = r.addScript(script({ url: 'https://cdn.example/x.js' }));
    expect(await r.originalLocation(cdn.scriptId, 0, 0)).toMatchObject({
      path: null,
      library: true,
    });
  });

  it('survives a missing or broken map', async () => {
    const { r } = resolver(['src/a.ts']);
    const s = r.addScript(script({ url: 'http://localhost:3000/a.js', sourceMapURL: 'a.js.map' }));
    expect(await r.originalLocation(s.scriptId, 0, 0)).toMatchObject({ path: null, library: true });
    const bad = r.addScript(
      script({ url: 'http://localhost:3000/b.js', sourceMapURL: 'data:application/json,{nope' }),
    );
    expect(await r.mapOf(bad.scriptId)).toBeNull();
  });

  it('picks the latest of hot reloaded copies of one module', async () => {
    const { r } = resolver(['src/a.ts']);
    const map = inline({
      version: 3,
      sources: ['/src/a.ts'],
      mappings: encodeMappings([[[0, 0, 0, 0]], [[0, 0, 1, 0]]]),
    });
    r.addScript(script({ url: 'http://localhost:5173/src/a.ts?t=1', sourceMapURL: map }));
    const newer = r.addScript(
      script({ url: 'http://localhost:5173/src/a.ts?t=2', sourceMapURL: map }),
    );
    const g = await r.generatedLocations('src/a.ts', 1);
    expect(g.map((x) => x.script.scriptId)).toEqual([newer.scriptId]);
  });

  it('places a breakpoint in every chunk that holds the line, and only where the line has code', async () => {
    const { r } = resolver(['src/shared.ts']);
    const withLine = inline({
      version: 3,
      sources: ['/src/shared.ts'],
      mappings: encodeMappings([[[0, 0, 5, 0]]]),
    });
    const elsewhere = inline({
      version: 3,
      sources: ['/src/shared.ts'],
      mappings: encodeMappings([[[0, 0, 60, 0]]]),
    });
    const a = r.addScript(
      script({ url: 'http://localhost:3000/chunk-a.js', sourceMapURL: withLine }),
    );
    const b = r.addScript(
      script({ url: 'http://localhost:3000/chunk-b.js', sourceMapURL: withLine }),
    );
    r.addScript(script({ url: 'http://localhost:3000/chunk-c.js', sourceMapURL: elsewhere }));
    const g = await r.generatedLocations('src/shared.ts', 5);
    expect(g.map((x) => x.script.scriptId)).toEqual([a.scriptId, b.scriptId]);
  });

  it('offsets inline scripts by where they start in the page', async () => {
    const { r } = resolver(['src/inline.ts']);
    const s = r.addScript(
      script({
        url: 'http://localhost:3000/index.html',
        startLine: 10,
        startColumn: 8,
        sourceMapURL: inline({
          version: 3,
          sources: ['/src/inline.ts'],
          mappings: encodeMappings([[[0, 0, 2, 0]]]),
        }),
      }),
    );
    expect(await r.originalLocation(s.scriptId, 10, 8)).toMatchObject({
      path: 'src/inline.ts',
      line: 2,
    });
    expect((await r.generatedLocations('src/inline.ts', 2))[0]).toMatchObject({
      line: 10,
      column: 8,
    });
  });

  it('forgets the scripts of a destroyed context', async () => {
    const { r } = resolver([]);
    r.addScript(script({ url: 'http://h/a.js', executionContextId: 1 }));
    r.addScript(script({ url: 'http://h/b.js', executionContextId: 2 }));
    r.clear(1);
    expect(r.scripts().map((s) => s.url)).toEqual(['http://h/b.js']);
  });

  it('resolves paths per worktree even when another window cached the same map', async () => {
    const map = inline({
      version: 3,
      sources: ['/src/a.ts'],
      mappings: encodeMappings([[[0, 0, 0, 0]]]),
    });
    const a = resolver([]).r;
    const b = resolver(['src/a.ts']).r;
    const sa = a.addScript(
      script({ url: 'http://localhost:5173/src/a.ts', sourceMapURL: map, hash: 'same' }),
    );
    expect(await a.originalLocation(sa.scriptId, 0, 0)).toMatchObject({
      path: null,
      library: true,
    });
    const sb = b.addScript(
      script({ url: 'http://localhost:5173/src/a.ts', sourceMapURL: map, hash: 'same' }),
    );
    expect(await b.originalLocation(sb.scriptId, 0, 0)).toMatchObject({
      path: 'src/a.ts',
      library: false,
    });
  });

  it('keeps one script per execution context when the same module runs in two frames', async () => {
    const { r } = resolver(['src/a.ts']);
    const map = inline({
      version: 3,
      sources: ['/src/a.ts'],
      mappings: encodeMappings([[[0, 0, 0, 0]]]),
    });
    const page = r.addScript(
      script({ url: 'http://localhost:5173/src/a.ts', sourceMapURL: map, executionContextId: 1 }),
    );
    const frame = r.addScript(
      script({ url: 'http://localhost:5173/src/a.ts', sourceMapURL: map, executionContextId: 2 }),
    );
    const g = await r.generatedLocations('src/a.ts', 0);
    expect(g.map((x) => x.script.scriptId).sort()).toEqual([page.scriptId, frame.scriptId].sort());
  });

  it('finds a file created after a first miss once the page loads it again', async () => {
    const files: string[] = [];
    const r = createSourceResolver({
      loadMap: async () => null,
      resolveInWorktree: async (c) =>
        c.kind === 'relative' && files.includes(c.path) ? c.path : null,
    });
    const map = inline({
      version: 3,
      sources: ['/src/new.ts'],
      mappings: encodeMappings([[[0, 0, 0, 0]]]),
    });
    r.addScript(script({ url: 'http://localhost:5173/src/new.ts', sourceMapURL: map, hash: 'n1' }));
    expect(await r.generatedLocations('src/new.ts', 0)).toEqual([]);
    // The file appears (created, checked out); the page reloads.
    files.push('src/new.ts');
    r.clear();
    r.addScript(script({ url: 'http://localhost:5173/src/new.ts', sourceMapURL: map, hash: 'n2' }));
    expect((await r.generatedLocations('src/new.ts', 0)).length).toBe(1);
  });
});

describe("worktree lookups for a map's sources", () => {
  it('skips library sources and never runs more than a few lookups at once', async () => {
    let inFlight = 0;
    let peak = 0;
    const looked: string[] = [];
    const r = createSourceResolver({
      loadMap: async () => null,
      resolveInWorktree: async (c) => {
        looked.push(c.path);
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((res) => setTimeout(res, 1));
        inFlight--;
        return null;
      },
    });
    const sources = [
      ...Array.from({ length: 40 }, (_, i) => `/src/f${i}.ts`),
      ...Array.from({ length: 40 }, (_, i) => `/node_modules/lib/m${i}.js`),
    ];
    const map = inline({ version: 3, sources, mappings: encodeMappings([[[0, 0, 0, 0]]]) });
    const s = r.addScript(
      script({ url: 'http://localhost:5173/app.js', sourceMapURL: map, hash: 'many' }),
    );
    await r.mapOf(s.scriptId);
    expect(looked.some((p) => p.includes('node_modules'))).toBe(false);
    expect(looked.filter((p) => p.includes('src/f')).length).toBeGreaterThanOrEqual(40);
    expect(peak).toBeLessThanOrEqual(8);
  });
});
