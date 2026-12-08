import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ highlightCode: vi.fn() }));
vi.mock('./api', () => ({ api }));

const { canHighlight, fetchHighlight, cachedHighlight } = await import('./codeHighlight');
const { fakeHighlightCode } = await import('./fakeHighlight');

beforeEach(() => {
  api.highlightCode.mockReset();
  api.highlightCode.mockImplementation(fakeHighlightCode);
});

describe('codeHighlight', () => {
  it('asks the Hub and turns its runs into tokens per block and line', async () => {
    const out = await fetchHighlight('typescript', ['const a = "x";\nlet b', 'return']);
    expect(api.highlightCode).toHaveBeenCalledWith('typescript', [
      'const a = "x";\nlet b',
      'return',
    ]);
    expect(out![0][0][0]).toEqual({ text: 'const', classes: ['hljs-keyword'] });
    expect(out![0][0]).toContainEqual({ text: '"x"', classes: ['hljs-string'] });
    expect(out![0][1][0]).toEqual({ text: 'let', classes: ['hljs-keyword'] });
    expect(out![1][0][0]).toEqual({ text: 'return', classes: ['hljs-keyword'] });
  });

  it('asks once for the same code and serves repeats from the cache', async () => {
    const [a, b] = await Promise.all([
      fetchHighlight('python', ['def f(): pass']),
      fetchHighlight('python', ['def f(): pass']),
    ]);
    expect(a).toBe(b);
    expect(cachedHighlight('python', ['def f(): pass'])).toBe(a);
    await fetchHighlight('python', ['def f(): pass']);
    expect(api.highlightCode).toHaveBeenCalledTimes(1);
  });

  it('answers null when the Hub fails or answers the wrong shape, and asks again later', async () => {
    api.highlightCode.mockRejectedValueOnce(new Error('offline'));
    expect(await fetchHighlight('go', ['func a()'])).toBeNull();
    api.highlightCode.mockResolvedValueOnce({ blocks: [] });
    expect(await fetchHighlight('go', ['func a()'])).toBeNull();
    expect(await fetchHighlight('go', ['func a()'])).not.toBeNull();
    expect(api.highlightCode).toHaveBeenCalledTimes(3);
  });

  it('skips plain text, empty input and more code than the Hub takes', () => {
    expect(canHighlight('plaintext', ['a'])).toBe(false);
    expect(canHighlight('typescript', [])).toBe(false);
    expect(canHighlight('typescript', [''])).toBe(false);
    expect(canHighlight('typescript', ['a'.repeat(300_001)])).toBe(false);
    expect(
      canHighlight(
        'typescript',
        Array.from({ length: 65 }, () => 'a'),
      ),
    ).toBe(false);
    expect(canHighlight('typescript', ['const a'])).toBe(true);
  });
});
