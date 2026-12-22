import { describe, expect, it } from 'vitest';
import { scriptKindOf, stripComments } from './sourceComments';

describe('stripComments', () => {
  it('blanks line, block, JSDoc and trailing comments, keeping offsets', () => {
    const src = [
      '#!/usr/bin/env node',
      '// secret one',
      '/** secret two',
      ' * more */',
      'const a = 1; // secret three',
      'call(/* secret four */ a);',
      '// secret five',
    ].join('\n');
    const out = stripComments('a.ts', src);
    expect(out).not.toMatch(/secret|more/);
    expect(out).toHaveLength(src.length);
    expect(out.indexOf('call(')).toBe(src.indexOf('call('));
    expect(out.split('\n')).toHaveLength(src.split('\n').length);
  });

  it('keeps comment-looking text inside literals', () => {
    const src = [
      `const url = 'https://example.com/*x*/';`,
      'const t = `// ${url} /* y */`;',
      'const re = /\\/\\*z/;',
    ].join('\n');
    expect(stripComments('a.ts', src)).toBe(src);
  });

  it('strips JSX comments and keeps JSX text', () => {
    const out = stripComments('a.tsx', 'const a = <p>// shown {/* hidden */}{b}</p>;');
    expect(out).toContain('// shown');
    expect(out).toContain('{b}');
    expect(out).not.toContain('hidden');
  });

  it('keeps code on the same line after a JSDoc comment holding a URL', () => {
    const out = stripComments('a.ts', '/** @see {@link https://x.test} */ reveal();');
    expect(out.trim()).toBe('reveal();');
  });

  it('refuses a file it cannot parse', () => {
    expect(scriptKindOf('dir.ts/readme')).toBeUndefined();
    expect(scriptKindOf('.ts')).toBeUndefined();
    expect(() => stripComments('a.css', '/* x */')).toThrow(/not a TS\/JS file/);
  });
});
