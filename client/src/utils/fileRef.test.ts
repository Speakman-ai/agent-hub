import { describe, expect, it } from 'vitest';
import {
  fileRefFromElement,
  parseFileTarget,
  fileRefFromHref,
  formatComposerInsert,
  formatSelectionForComposer,
  parseFileRef,
  spliceBlockAtCaret,
} from './fileRef';

describe('parseFileRef', () => {
  it('reads path, path:line and path:line:col', () => {
    expect(parseFileRef('server/index.ts')).toEqual({ path: 'server/index.ts' });
    expect(parseFileRef('server/index.ts:42')).toEqual({ path: 'server/index.ts', line: 42 });
    expect(parseFileRef('server/index.ts:42:7')).toEqual({
      path: 'server/index.ts',
      line: 42,
      column: 7,
    });
  });

  it('reads root-level files with a line suffix', () => {
    expect(parseFileRef('package.json:42')).toEqual({ path: 'package.json', line: 42 });
    expect(parseFileRef('README.md:7')).toEqual({ path: 'README.md', line: 7 });
    expect(parseFileRef('Dockerfile:3')).toEqual({ path: 'Dockerfile', line: 3 });
    expect(parseFileRef('index.ts:3:9')).toEqual({ path: 'index.ts', line: 3, column: 9 });
  });

  it('still refuses URLs and hosts that carry a port or line-like suffix', () => {
    for (const text of [
      'http://localhost:3000',
      'https://example.com/a.ts:12',
      'localhost:3000',
      'example.com:443',
      'file:///a.ts:3',
      'mailto:a@b.md',
    ]) {
      expect(parseFileRef(text)).toBeNull();
    }
  });

  it('takes the first line of a range and GitHub-style anchors', () => {
    expect(parseFileRef('a/b.py:10-20')).toEqual({ path: 'a/b.py', line: 10 });
    expect(parseFileRef('a/b.py#L10')).toEqual({ path: 'a/b.py', line: 10 });
    expect(parseFileRef('a/b.py#L10-L20')).toEqual({ path: 'a/b.py', line: 10 });
  });

  it('accepts absolute, dot-relative and Windows paths, bare well-known files and dotfiles', () => {
    expect(parseFileRef('/home/me/repo/src/a.ts:3')).toEqual({
      path: '/home/me/repo/src/a.ts',
      line: 3,
    });
    expect(parseFileRef('./src/a.tsx')).toEqual({ path: './src/a.tsx' });
    expect(parseFileRef('C:\\repo\\src\\a.ts:5')).toEqual({ path: 'C:\\repo\\src\\a.ts', line: 5 });
    expect(parseFileRef('package.json')).toEqual({ path: 'package.json' });
    expect(parseFileRef('Dockerfile')).toEqual({ path: 'Dockerfile' });
    expect(parseFileRef('.env')).toEqual({ path: '.env' });
    expect(parseFileRef('app/(auth)/page.tsx')).toEqual({ path: 'app/(auth)/page.tsx' });
  });

  it('refuses things that look like paths but are URLs', () => {
    for (const url of [
      'https://example.com/a.ts',
      'http://localhost:3000/index.html',
      'file:///etc/passwd',
      'mailto:me@example.com',
      'ftp://host/a.txt',
      'www.example.com/a.js',
      'example.com:443',
    ]) {
      expect(parseFileRef(url)).toBeNull();
    }
  });

  it('refuses identifiers, versions, prose and folders', () => {
    for (const text of [
      'obj.method',
      'console.log',
      'v1.2.3',
      '1.5',
      'npm run build',
      'src/routes',
      'node_modules/',
      '~/notes.md',
      'a//b.ts',
      '',
      'e.g.',
    ]) {
      expect(parseFileRef(text)).toBeNull();
    }
  });
});

describe('parseFileTarget', () => {
  it('keeps the location suffix and drops URLs and folders', () => {
    expect(parseFileTarget('Makefile.local:3:2')).toEqual({
      path: 'Makefile.local',
      line: 3,
      column: 2,
    });
    expect(parseFileTarget('C:\\repo\\deploy')).toEqual({ path: 'C:\\repo\\deploy' });
    expect(parseFileTarget('http://localhost:3000')).toBeNull();
    expect(parseFileTarget('~/notes')).toBeNull();
    expect(parseFileTarget('src\\')).toBeNull();
  });
});

describe('fileRefFromHref', () => {
  it('reads relative links and file:// URLs', () => {
    expect(fileRefFromHref('src/a.ts#L12')).toEqual({ path: 'src/a.ts', line: 12 });
    expect(fileRefFromHref('src/my%20component.tsx#L2')).toEqual({
      path: 'src/my component.tsx',
      line: 2,
    });
    expect(fileRefFromHref('scripts/deploy')).toEqual({ path: 'scripts/deploy' });
    expect(fileRefFromHref('package.json:42')).toEqual({ path: 'package.json', line: 42 });
    expect(fileRefFromHref('file:///repo/src/a.ts#L4')).toEqual({
      path: '/repo/src/a.ts',
      line: 4,
    });
  });

  it('leaves web links and Hub routes alone', () => {
    expect(fileRefFromHref('https://github.com/x/y/blob/main/a.ts')).toBeNull();
    expect(fileRefFromHref('/projects/p/board?card=c1')).toBeNull();
    expect(fileRefFromHref('#section')).toBeNull();
    expect(fileRefFromHref('mailto:me@example.com')).toBeNull();
    expect(fileRefFromHref('javascript:alert(1)')).toBeNull();
    expect(fileRefFromHref('data:text/plain,x.ts')).toBeNull();
    expect(fileRefFromHref('www.example.com/a.ts')).toBeNull();
    expect(fileRefFromHref('src/routes/')).toBeNull();
    expect(fileRefFromHref(null)).toBeNull();
  });
});

describe('fileRefFromElement', () => {
  function el(html: string, selector: string): Element {
    const root = document.createElement('div');
    root.innerHTML = html;
    return root.querySelector(selector)!;
  }

  it('reads inline code, but not a code block', () => {
    expect(fileRefFromElement(el('<p><code>src/a.ts:3</code></p>', 'code'))).toEqual({
      path: 'src/a.ts',
      line: 3,
    });
    expect(fileRefFromElement(el('<pre><code>src/a.ts:3</code></pre>', 'code'))).toBeNull();
  });

  it('follows the link around inline code instead of the code text', () => {
    expect(
      fileRefFromElement(el('<a href="https://example.com"><code>src/a.ts</code></a>', 'code')),
    ).toBeNull();
    expect(fileRefFromElement(el('<a href="src/b.ts#L2"><code>b</code></a>', 'code'))).toEqual({
      path: 'src/b.ts',
      line: 2,
    });
  });

  it('reads data-file-path rows with an optional line', () => {
    expect(
      fileRefFromElement(
        el('<div data-file-path="/w/src/a.ts" data-file-line="9"><span>a.ts</span></div>', 'span'),
      ),
    ).toEqual({ path: '/w/src/a.ts', line: 9 });
  });

  it('takes diff header paths as given: no extension, spaces, colons', () => {
    const header = (p: string) =>
      fileRefFromElement(el(`<div data-file-path="${p}"><span>x</span></div>`, 'span'));
    expect(header('scripts/deploy')).toEqual({ path: 'scripts/deploy' });
    expect(header('src/my component.tsx')).toEqual({ path: 'src/my component.tsx' });
    expect(header('/Users/me/My Projects/repo/session-1/a.ts')).toEqual({
      path: '/Users/me/My Projects/repo/session-1/a.ts',
    });
    expect(header('notes:12')).toEqual({ path: 'notes:12' });
    expect(header('https://example.com/a.ts')).toBeNull();
    expect(header('javascript:alert(1)')).toBeNull();
    expect(header('')).toBeNull();
  });
});

describe('formatSelectionForComposer', () => {
  it('writes the path, line range and a fenced block in the language', () => {
    expect(
      formatSelectionForComposer({
        path: 'src/a.tsx',
        startLine: 3,
        endLine: 5,
        languageId: 'typescriptreact',
        text: 'const a = 1;\nconst b = 2;\n',
      }),
    ).toBe('`src/a.tsx` lines 3-5:\n```tsx\nconst a = 1;\nconst b = 2;\n```\n');
  });

  it('says line for one line and lengthens the fence past backticks in the text', () => {
    expect(
      formatSelectionForComposer({
        path: 'README.md',
        startLine: 7,
        endLine: 7,
        languageId: 'markdown',
        text: '```js',
      }),
    ).toBe('`README.md` line 7:\n````markdown\n```js\n````\n');
  });
});

describe('spliceBlockAtCaret', () => {
  const block = 'BLOCK\n';
  it('fills an empty composer', () => {
    expect(spliceBlockAtCaret('', 0, block)).toEqual({ value: 'BLOCK\n', caret: 6 });
  });

  it('puts a blank line after existing text at the end', () => {
    expect(spliceBlockAtCaret('look at this', 12, block)).toEqual({
      value: 'look at this\n\nBLOCK\n',
      caret: 20,
    });
  });

  it('inserts at the caret in the middle, a blank line on each side', () => {
    expect(spliceBlockAtCaret('before\nafter', 7, block).value).toBe('before\n\nBLOCK\n\nafter');
  });
});

describe('formatComposerInsert', () => {
  const selection = {
    path: 'src/a.ts',
    startLine: 4,
    endLine: 4,
    languageId: 'typescript',
    text: 'return x;',
  };

  it('formats a selection as before', () => {
    expect(formatComposerInsert(selection)).toBe(formatSelectionForComposer(selection));
  });

  it('puts a prompt before the code it is about', () => {
    expect(formatComposerInsert({ prompt: 'Fix this finding.\n', selection })).toBe(
      `Fix this finding.\n\n${formatSelectionForComposer(selection)}`,
    );
    expect(formatComposerInsert({ prompt: 'Fix this finding.' })).toBe('Fix this finding.\n');
  });

  it('ignores anything else', () => {
    expect(formatComposerInsert({ prompt: '  ' })).toBeNull();
    expect(formatComposerInsert({ path: 'a.ts' })).toBeNull();
    expect(formatComposerInsert(null)).toBeNull();
  });
});
