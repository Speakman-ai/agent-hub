import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findSchemaTests } from './released-schema-readers.js';

let root: string;
const write = (file: string, ...lines: string[]) => {
  const full = path.join(root, file);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, lines.join('\n'));
};

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'schema-readers-'));
  write(
    'test/loader.ts',
    "const SCHEMA = path.join(HERE, 'fixtures/released-schema.sql');",
    'export function createReleased(dir: string) { return readFileSync(SCHEMA); }',
    'export const unrelated = 1;',
  );
  write(
    'made/hub.ts',
    "import { createReleased as create } from '../test/loader.js';",
    'const fill = () => create("x");',
    'export function createHub() { return fill(); }',
    'export function createCheckout() {}',
  );
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('the tests that use the released schema', () => {
  it('include a new test file, however it gets to the schema', () => {
    expect(findSchemaTests(root)).toEqual([]);
    write('a-reads-it.test.ts', "readFileSync('test/fixtures/released-schema.sql');");
    write(
      'b-loads-it.test.ts',
      "import { createReleased } from './test/loader.js';",
      'createReleased("d");',
    );
    write(
      'deep/c-through-helper.test.ts',
      "import { createHub } from '../made/hub.js';",
      'createHub();',
    );
    write('d-dynamic.test.ts', "const { createHub } = await import('./made/hub.js');");
    write('e-namespace.test.ts', "import * as hub from './made/hub.js';", 'hub.createHub();');
    write('barrel.ts', "export { createHub as make } from './made/hub.js';");
    write('f-barrel.test.ts', "import { make } from './barrel.js';", 'make();');
    write('runs.ts', "import { createHub } from './made/hub.js';", 'createHub();');
    write('g-side-effect.test.ts', "import './runs.js';");
    expect(findSchemaTests(root)).toEqual([
      'a-reads-it.test.ts',
      'b-loads-it.test.ts',
      'd-dynamic.test.ts',
      'deep/c-through-helper.test.ts',
      'e-namespace.test.ts',
      'f-barrel.test.ts',
      'g-side-effect.test.ts',
    ]);
  });

  it.each([
    ['a named function', 'export default function load() { return create("x"); }'],
    ['a function without a name', 'export default function () { return create("x"); }'],
    ['a class', 'export default class Loader { db = create("x"); }'],
    ['a constant', 'const load = () => create("x");\nexport default load;'],
    ['a renamed export', 'const load = () => create("x");\nexport { load as default };'],
  ])('include one that imports %s as the default', (_what, code) => {
    write('reader.ts', "import { createReleased as create } from './test/loader.js';", code);
    write('through.ts', "import load from './reader.js';", 'export const viaDefault = () => load;');
    write('direct.test.ts', "import anyName from './reader.js';", 'anyName;');
    write('chain.test.ts', "import { viaDefault } from './through.js';", 'viaDefault();');
    expect(findSchemaTests(root)).toEqual(['chain.test.ts', 'direct.test.ts']);
  });

  describe('and import only something else of a module', () => {
    const importing = (...code: string[]) => {
      write(
        'module.ts',
        "import { createReleased } from './test/loader.js';",
        ...code,
        'export const other = 1;',
      );
      write('through.ts', "export { other } from './module.js';");
      write('direct.test.ts', "import { other } from './module.js';", 'other;');
      write('chain.test.ts', "import { other } from './through.js';", 'other;');
      write('dynamic.test.ts', "const { other } = await import('./through.js');");
      write('typed.test.ts', "import type { other } from './module.js';");
      return findSchemaTests(root);
    };

    it.each([
      ['reads it', "const schema = readFileSync('fixtures/released-schema.sql', 'utf8');"],
      ['calls the loader', "const db = createReleased('x');"],
      [
        'calls it through a later function',
        'const db = make();',
        'function make() { return createReleased("x"); }',
      ],
      ['calls it inside a value', 'export const all = { dbs: [createReleased("x")] };'],
      ['calls it in a function run at once', 'const db = (() => createReleased("x"))();'],
      ['calls it in a callback', 'const dbs = [1].map(() => createReleased("x"));'],
      ['calls it in a static field', 'class A { static db = createReleased("x"); }'],
      ['calls it in a static block', 'class A { static { createReleased("x"); } }'],
      ['calls it for the default export', 'export default createReleased("x");'],
      ['calls it in a statement', 'if (true) createReleased("x");'],
    ])('are included when loading it %s', (_what, ...code) => {
      expect(importing(...code)).toEqual(['chain.test.ts', 'direct.test.ts', 'dynamic.test.ts']);
    });

    it.each([
      ['a function', 'export const load = () => createReleased("x");'],
      ['a method', 'export const api = { load() { return createReleased("x"); } };'],
      [
        'a class made later',
        'export class A { db = createReleased("x"); get() { return createReleased("y"); } }',
      ],
      ['a path', "const FILE = path.join(HERE, 'released-schema.sql');"],
      ['the default export', 'export default () => createReleased("x");'],
      ['an import on demand', "const load = () => import('./test/loader.js');"],
    ])('are left out when only %s would use it', (_what, code) => {
      expect(importing(code)).toEqual([]);
    });
  });

  it('leave out a test that uses something else of the same module', () => {
    write('other.test.ts', "import { createCheckout } from './made/hub.js';", 'createCheckout();');
    write(
      'mention.test.ts',
      '// See released-schema.sql.',
      "import { unrelated } from './test/loader.js';",
    );
    expect(findSchemaTests(root)).toEqual([]);
  });

  it('are found in this repo', () => {
    // Uses only createCheckout of create-hub.ts.
    expect(findSchemaTests()).not.toContain('project-setup-status.test.ts');
    expect(findSchemaTests()).toEqual(
      expect.arrayContaining([
        'db-missing-columns.test.ts',
        'preview-fixture/bulk/create-hub.test.ts',
      ]),
    );
  });
});
