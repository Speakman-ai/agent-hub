import {
  DEFAULT_IGNORE_GLOBS,
  globToRegExp,
  isSecretPath,
  matchesAnyGlob,
  MAX_DOCUMENT_CHARS,
  skipReason,
  type SkipInput,
} from './skip.js';

const BASE: SkipInput = {
  scheme: 'file',
  relativePath: 'src/app.ts',
  length: 1_000,
  readOnly: false,
  selectionEmpty: true,
  suggestWidgetOpen: false,
  ignoreGlobs: DEFAULT_IGNORE_GLOBS,
};

describe('secret-looking files', () => {
  it.each([
    '.env',
    '.env.local',
    'config/.env.production',
    'deploy/prod.env',
    'certs/server.pem',
    'certs/server.key',
    'tls.crt',
    'store.p12',
    'id_rsa',
    'home/.ssh/config',
    '.aws/credentials',
    '.npmrc',
    '.netrc',
    'secrets.yaml',
    'service-account-prod.json',
    'infra/prod.tfvars',
  ])('skips %s', (p) => {
    expect(isSecretPath(p)).toBe(true);
    expect(skipReason({ ...BASE, relativePath: p })).toBe('secret');
  });

  it.each(['src/env.ts', 'src/environment.ts', 'docs/keys.md', 'src/secretary.ts', 'README.md'])(
    'completes %s',
    (p) => {
      expect(isSecretPath(p)).toBe(false);
      expect(skipReason({ ...BASE, relativePath: p })).toBeNull();
    },
  );

  it('skips named untitled buffers by the path they will be saved to', () => {
    expect(skipReason({ ...BASE, scheme: 'untitled', relativePath: '.env' })).toBe('secret');
    expect(skipReason({ ...BASE, scheme: 'untitled', relativePath: 'node_modules/x/a.js' })).toBe(
      'ignored',
    );
    expect(skipReason({ ...BASE, scheme: 'untitled', relativePath: 'Untitled-1' })).toBeNull();
  });

  it('checks the full path, so a workspace opened inside a secret folder stays secret', () => {
    expect(skipReason({ ...BASE, relativePath: 'config', fullPath: '/home/u/.ssh/config' })).toBe(
      'secret',
    );
    expect(
      skipReason({ ...BASE, relativePath: 'config', fullPath: '/home/u/project/config' }),
    ).toBeNull();
  });

  it('skips secret files even with an empty ignore list', () => {
    expect(skipReason({ ...BASE, relativePath: '.env', ignoreGlobs: [] })).toBe('secret');
  });
});

describe('ignore globs', () => {
  it('matches globs as VS Code settings write them', () => {
    expect(globToRegExp('**/node_modules/**').test('node_modules/a/b.js')).toBe(true);
    expect(globToRegExp('**/node_modules/**').test('pkg/node_modules/a.js')).toBe(true);
    expect(globToRegExp('src/*.ts').test('src/a.ts')).toBe(true);
    expect(globToRegExp('src/*.ts').test('src/deep/a.ts')).toBe(false);
    expect(globToRegExp('*.{md,txt}').test('docs/notes.txt')).toBe(true);
    expect(globToRegExp('file?.js').test('file1.js')).toBe(true);
    expect(globToRegExp('a.b').test('axb')).toBe(false);
  });

  it('skips files on the user list and the defaults', () => {
    expect(skipReason({ ...BASE, relativePath: 'node_modules/x/index.js' })).toBe('ignored');
    expect(skipReason({ ...BASE, relativePath: 'web/app.min.js' })).toBe('ignored');
    expect(skipReason({ ...BASE, relativePath: 'package-lock.json' })).toBe('ignored');
    expect(skipReason({ ...BASE, relativePath: 'gen/api.ts', ignoreGlobs: ['gen/**'] })).toBe(
      'ignored',
    );
    expect(skipReason({ ...BASE, relativePath: 'src/gen.ts', ignoreGlobs: ['gen/**'] })).toBeNull();
  });

  it('ignores blank and broken globs instead of throwing', () => {
    expect(matchesAnyGlob('src/a.ts', ['', '   ', '{unclosed'])).toBe(false);
  });
});

describe('other skips', () => {
  it('completes only files and untitled buffers', () => {
    expect(skipReason({ ...BASE, scheme: 'untitled', relativePath: 'Untitled-1' })).toBeNull();
    for (const scheme of ['output', 'vscode-scm', 'git', 'agenthub-turn']) {
      expect(skipReason({ ...BASE, scheme })).toBe('scheme');
    }
  });

  it('skips very large, read-only, selected and suggest-widget cases', () => {
    expect(skipReason({ ...BASE, length: MAX_DOCUMENT_CHARS + 1 })).toBe('too-large');
    expect(skipReason({ ...BASE, readOnly: true })).toBe('read-only');
    expect(skipReason({ ...BASE, selectionEmpty: false })).toBe('selection');
    expect(skipReason({ ...BASE, suggestWidgetOpen: true })).toBe('suggest-widget');
  });
});
