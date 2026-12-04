import { cleanCompletion, closedFrom, streamComplete, type CleanInput } from './postprocess.js';

function clean(raw: string, over: Partial<Omit<CleanInput, 'raw'>> = {}) {
  return cleanCompletion({ raw, prefix: '', suffix: '', mode: 'line', maxLines: 8, ...over });
}

describe('cleanCompletion', () => {
  it('strips code fences and the cursor marker', () => {
    expect(clean('```ts\nfoo(1);\n```')).toBe('foo(1);');
    expect(clean('~~~\nbar\n~~~', { mode: 'block' })).toBe('bar');
    expect(clean('baz<CURSOR>')).toBe('baz');
  });

  it('keeps fences that are part of an unwrapped completion', () => {
    const md = 'Example:\n```ts\nconst x = 1;\n```';
    expect(clean(md, { mode: 'block', prefix: '## Usage\n' })).toBe(md);
    // Inside a wrapper, only a line of the same fence closes it.
    expect(clean('````md\nSee:\n```ts\nx();\n```\n````\ntrailing', { mode: 'block' })).toBe(
      'See:\n```ts\nx();\n```',
    );
  });

  it('strips the current line the model echoed', () => {
    expect(clean('const total = a + b;', { prefix: 'x\nconst total = ' })).toBe('a + b;');
    expect(clean('  return x;', { prefix: 'f() {\n  return ' })).toBe('x;');
  });

  it('strips the word the cursor is in when the model repeats it', () => {
    expect(clean('console.log(x);', { prefix: 'if (a) con' })).toBe('sole.log(x);');
    expect(clean('sole.log(x);', { prefix: 'if (a) con' })).toBe('sole.log(x);');
  });

  it('strips code the model echoed from after the cursor', () => {
    expect(clean('a, b);', { prefix: 'f(', suffix: ');\nnext();' })).toBe('a, b');
    expect(clean('a, b)', { prefix: 'f(', suffix: ')' })).toBe('a, b');
    expect(clean('name"]', { prefix: 'x["', suffix: '"]' })).toBe('name');
  });

  it('keeps closing brackets and quotes the completion itself needs', () => {
    expect(clean('g()', { prefix: 'f(', suffix: ')' })).toBe('g()');
    expect(clean('g());', { prefix: 'f(', suffix: ');' })).toBe('g()');
    expect(clean('a[0]]', { prefix: 'x[', suffix: ']' })).toBe('a[0]');
    expect(clean('"a"', { prefix: 'f(', suffix: ')' })).toBe('"a"');
    expect(clean('"a")', { prefix: 'f(', suffix: ')' })).toBe('"a"');
    expect(clean('{ a: 1 }', { prefix: 'f(', suffix: '}' })).toBe('{ a: 1 }');
  });

  it('ignores brackets and quotes inside strings when matching the code after the cursor', () => {
    expect(clean('"(")', { prefix: 'f(', suffix: ')' })).toBe('"("');
    expect(clean('"(")', { prefix: 'f(', suffix: ');' })).toBe('"("');
    expect(clean('"\\")")', { prefix: 'f(', suffix: ')' })).toBe('"\\")"');
    expect(clean("')'", { prefix: 'f(', suffix: ')' })).toBe("')'");
    expect(clean('`a${b}`)', { prefix: 'f(', suffix: ')' })).toBe('`a${b}`');
  });

  it('drops a repeated rest of the line only when that does not unbalance it', () => {
    expect(clean('1;', { prefix: 'x = ', suffix: ';' })).toBe('1');
    expect(clean('foo()', { prefix: 'x = ', suffix: '()' })).toBe('foo');
    expect(clean('h(1)', { prefix: 'g(', suffix: '))' })).toBe('h(1)');
  });

  it('keeps one line in line mode', () => {
    expect(clean('first\nsecond')).toBe('first');
    expect(clean('\nsecond')).toBeNull();
  });

  it('caps a block and cuts where the model rewrites what follows', () => {
    const raw = Array.from({ length: 20 }, (_, i) => `l${i}`).join('\n');
    expect(clean(raw, { mode: 'block', maxLines: 3, prefix: '  ' })?.split('\n')).toEqual([
      'l0',
      'l1',
      'l2',
    ]);
    expect(
      clean('\n  return 1;\n}\n\nfunction g() {}', {
        mode: 'block',
        prefix: 'function f() {',
        suffix: '\n}\n',
      }),
    ).toBe('\n  return 1;');
    // A nested closing brace is not the one after the cursor.
    expect(
      clean('if (a) {\n    b();\n  }\n}', {
        mode: 'block',
        prefix: 'function f() {\n  ',
        suffix: '\n}',
      }),
    ).toBe('if (a) {\n    b();\n  }');
  });

  it('starts a block on a blank line without an extra line break', () => {
    expect(clean('\n\nreturn 1;', { mode: 'block', prefix: 'f() {\n  ' })).toBe('return 1;');
  });

  it('drops empty, whitespace and already-present answers', () => {
    expect(clean('')).toBeNull();
    expect(clean('   \n ')).toBeNull();
    expect(clean('```\n```')).toBeNull();
    expect(clean('foo();', { suffix: 'foo();\nbar();' })).toBeNull();
    expect(clean(')', { suffix: ')' })).toBeNull();
  });
});

describe('streamComplete', () => {
  it('stops a line completion at its first full line', () => {
    expect(streamComplete('foo', 'line', 8)).toBe(false);
    expect(streamComplete('foo(1);\n', 'line', 8)).toBe(true);
    expect(streamComplete('\n', 'line', 8)).toBe(false);
  });

  it('waits for a fence line to finish, and stops at a closing fence', () => {
    expect(streamComplete('```typ', 'line', 8)).toBe(false);
    expect(streamComplete('```ts\n', 'line', 8)).toBe(false);
    expect(streamComplete('```ts\nfoo\n', 'line', 8)).toBe(true);
    expect(streamComplete('```ts\na\nb\n```', 'block', 8)).toBe(true);
  });

  it('keeps streaming past a fence inside an unwrapped completion', () => {
    expect(streamComplete('Example:\n```ts\nconst x = 1;\n', 'block', 8)).toBe(false);
    expect(streamComplete('```ts\nfoo();\n```ts', 'block', 8)).toBe(false);
  });

  it('stops a block past its line cap', () => {
    expect(streamComplete('a\nb\nc', 'block', 3)).toBe(false);
    expect(streamComplete('a\nb\nc\nd\ne', 'block', 3)).toBe(true);
  });
});

describe('closedFrom', () => {
  it('maps each closer to its opener, skipping string contents', () => {
    expect(closedFrom('f(g())')).toEqual([-1, -1, -1, -1, 3, 1]);
    expect(closedFrom('f("(")')).toEqual([-1, -1, -1, -1, 2, 1]);
    expect(closedFrom('a)')).toEqual([-1, -1]);
    expect(closedFrom('"\\")"').at(-1)).toBe(0);
  });
});
