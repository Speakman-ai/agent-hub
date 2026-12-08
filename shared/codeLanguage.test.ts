import { describe, expect, it } from 'vitest';
import {
  PLAIN_LANGUAGE,
  highlightDiffLines,
  languageForPath,
  tokenStyle,
  tokensByLine,
  tokensFromHast,
  tokensFromHljsHtml,
  type SyntaxToken,
} from './codeLanguage';
import { syntax } from './designTokens';

describe('languageForPath', () => {
  it.each([
    ['client/src/App.tsx', 'typescript'],
    ['server/index.ts', 'typescript'],
    ['a/b.MJS', 'javascript'],
    ['package.json', 'json'],
    ['docs/README.md', 'markdown'],
    ['styles/app.scss', 'scss'],
    ['.agent-hub/ci.yaml', 'yaml'],
    ['tool.py', 'python'],
    ['main.go', 'go'],
    ['lib.rs', 'rust'],
    ['run.sh', 'bash'],
    ['Dockerfile', 'dockerfile'],
    ['server/docker/Dockerfile.runner', 'dockerfile'],
    ['Makefile', 'makefile'],
    ['.env.local', 'bash'],
    ['C:\\repo\\pyproject.toml', 'ini'],
  ])('%s -> %s', (path, lang) => {
    expect(languageForPath(path)).toBe(lang);
  });

  it.each([
    ['notes.unknownext'],
    ['LICENSE'],
    ['.gitignore'],
    ['image.png'],
    [''],
    [null],
    [undefined],
    ['constructor'],
    ['src/example.constructor'],
    ['__proto__'],
    ['a.__proto__'],
    ['a.toString'],
    ['hasOwnProperty'],
  ])('%s falls back to plain text', (path) => {
    expect(languageForPath(path)).toBe(PLAIN_LANGUAGE);
  });
});

describe('tokensFromHljsHtml', () => {
  it('keeps nested classes and decodes entities', () => {
    const html =
      '<span class="hljs-keyword">const</span> a = <span class="hljs-string">&quot;&lt;b&gt; &amp; &#x27;c&#x27;&quot;</span>;' +
      '<span class="hljs-meta">@x<span class="hljs-keyword">y</span></span>';
    expect(tokensFromHljsHtml(html)).toEqual([
      { text: 'const', classes: ['hljs-keyword'] },
      { text: ' a = ', classes: [] },
      { text: `"<b> & 'c'"`, classes: ['hljs-string'] },
      { text: ';', classes: [] },
      { text: '@x', classes: ['hljs-meta'] },
      { text: 'y', classes: ['hljs-meta', 'hljs-keyword'] },
    ]);
  });
});

describe('tokensFromHast', () => {
  it('reads a lowlight tree', () => {
    const root = {
      type: 'root',
      children: [
        {
          type: 'element',
          properties: { className: ['hljs-title', 'function_'] },
          children: [{ type: 'text', value: 'run' }],
        },
        { type: 'text', value: '()' },
      ],
    };
    expect(tokensFromHast(root)).toEqual([
      { text: 'run', classes: ['hljs-title', 'function_'] },
      { text: '()', classes: [] },
    ]);
  });
});

describe('tokensByLine', () => {
  it('splits a multi-line span and keeps its classes on each line', () => {
    const lines = tokensByLine([
      { text: 'a ', classes: [] },
      { text: '/* x\ny */', classes: ['hljs-comment'] },
      { text: '\n\nz', classes: [] },
    ]);
    expect(lines).toEqual([
      [
        { text: 'a ', classes: [] },
        { text: '/* x', classes: ['hljs-comment'] },
      ],
      [{ text: 'y */', classes: ['hljs-comment'] }],
      [],
      [{ text: 'z', classes: [] }],
    ]);
  });
});

describe('highlightDiffLines', () => {
  const fake = (code: string): SyntaxToken[] => [{ text: code, classes: ['side'] }];

  it('highlights each side of each hunk and strips the prefix', () => {
    const calls: string[] = [];
    const lines = [
      { text: '--- a/x.ts', type: 'meta' },
      { text: '@@ -1,2 +1,2 @@', type: 'hunk' },
      { text: ' keep', type: 'context' },
      { text: '-old', type: 'del' },
      { text: '+new', type: 'add' },
      { text: '@@ -9 +9 @@', type: 'hunk' },
      { text: '+later', type: 'add' },
    ];
    const out = highlightDiffLines(lines, 'typescript', (code, lang) => {
      calls.push(`${lang}:${code}`);
      return fake(code);
    });
    expect(calls).toEqual(['typescript:keep\nold', 'typescript:keep\nnew', 'typescript:later']);
    expect(out[0]).toBeNull();
    expect(out[1]).toBeNull();
    expect(out[2]).toEqual([{ text: 'keep', classes: ['side'] }]);
    expect(out[3]).toEqual([{ text: 'old', classes: ['side'] }]);
    expect(out[4]).toEqual([{ text: 'new', classes: ['side'] }]);
    expect(out[5]).toBeNull();
    expect(out[6]).toEqual([{ text: 'later', classes: ['side'] }]);
  });
});

describe('tokenStyle', () => {
  it('colors by the syntax tokens', () => {
    expect(tokenStyle(['hljs-keyword'])).toEqual({ color: syntax.keyword });
    expect(tokenStyle(['hljs-comment'])).toEqual({ color: syntax.comment, fontStyle: 'italic' });
  });
  it('prefers the more specific selector and the innermost span', () => {
    expect(tokenStyle(['hljs-title', 'class_'])).toEqual({ color: syntax.type });
    expect(tokenStyle(['hljs-meta', 'hljs-string'])).toEqual({ color: syntax.string });
  });
  it('is null for plain text', () => {
    expect(tokenStyle([])).toBeNull();
    expect(tokenStyle(['unknown'])).toBeNull();
  });
});

describe('scopedHighlightJsCss', () => {
  it('scopes every rule and sets the plain color on the scope', async () => {
    const { scopedHighlightJsCss } = await import('./syntaxHighlight');
    const css = scopedHighlightJsCss('.wrap');
    expect(css.startsWith(`.wrap {\n  color: ${syntax.plain};`)).toBe(true);
    expect(css).toContain(`.wrap .hljs-keyword`);
    expect(css).toContain(`.wrap .hljs-title.function_`);
    expect(css).not.toMatch(/^\.hljs/m);
  });
});
