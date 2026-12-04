import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import {
  shellCommands,
  LOG_FAILURE_MESSAGE_MAX,
  findPackageDirs,
  logFailuresFromStepOutput,
  parseLogFailures,
  placeLogPath,
  type PathContext,
} from './log-failures.js';

const ESC = String.fromCharCode(27);
const c = (code: number, s: string): string => `${ESC}[${code}m${s}${ESC}[0m`;

const STYLISH = [
  '> agent-hub@1.0.0 lint',
  '> node scripts/run-eslint.mjs .',
  '',
  '/github/workspace/server/finalize/foo.ts',
  "  12:7   error    'unused' is assigned a value but never used  @typescript-eslint/no-unused-vars",
  '  20:1   warning  Unexpected console statement                 no-console',
  '',
  '/github/workspace/client/src/App.tsx',
  '  3:10  error  Parsing error: Unexpected token',
  '',
  '✖ 3 problems (2 errors, 1 warning)',
];

describe('parseLogFailures: ESLint stylish', () => {
  it('reads errors with file, line, column and rule, and drops warnings', () => {
    const out = parseLogFailures(STYLISH);
    expect(
      out.map(({ kind, path, line, column, message }) => ({ kind, path, line, column, message })),
    ).toEqual([
      {
        kind: 'lint',
        path: '/github/workspace/server/finalize/foo.ts',
        line: 12,
        column: 7,
        message: "'unused' is assigned a value but never used (@typescript-eslint/no-unused-vars)",
      },
      {
        kind: 'lint',
        path: '/github/workspace/client/src/App.tsx',
        line: 3,
        column: 10,
        message: 'Parsing error: Unexpected token',
      },
    ]);
  });

  it('strips ANSI colors first', () => {
    const colored = [
      c(4, '/github/workspace/server/a.ts'),
      `  ${c(2, '4:2')}  ${c(31, 'error')}  Missing semicolon  ${c(2, 'semi')}`,
      '',
      c(31, c(1, '✖ 1 problem (1 error, 0 warnings)')),
    ];
    expect(parseLogFailures(colored)).toMatchObject([
      {
        kind: 'lint',
        path: '/github/workspace/server/a.ts',
        line: 4,
        column: 2,
        message: 'Missing semicolon (semi)',
      },
    ]);
  });

  it('keeps nothing from warnings-only output that passed the warning budget', () => {
    const lines = [
      '/repo/a.ts',
      '  1:1  warning  Unexpected console statement  no-console',
      '',
      '✖ 1 problem (0 errors, 1 warning)',
    ];
    expect(parseLogFailures(lines)).toEqual([]);
  });

  it('keeps only the warnings of the ESLint run that failed on --max-warnings', () => {
    const lines = [
      '> app@1.0.0 lint:client',
      '> eslint client',
      '',
      '/repo/client/a.ts',
      '  1:1  warning  Unexpected console statement  no-console',
      '',
      '✖ 1 problem (0 errors, 1 warning)',
      '',
      '> app@1.0.0 lint:server',
      '> eslint server --max-warnings 0',
      '',
      '/repo/server/b.ts',
      '  2:2  warning  Unexpected console statement  no-console',
      '',
      '✖ 1 problem (0 errors, 1 warning)',
      '',
      'ESLint found too many warnings (maximum: 0).',
    ];
    expect(parseLogFailures(lines).map((f) => f.path)).toEqual(['/repo/server/b.ts']);
  });

  it('keeps warnings when the step failed on --max-warnings', () => {
    const lines = [
      '/repo/a.ts',
      '  1:1  warning  Unexpected console statement  no-console',
      '',
      '✖ 1 problem (0 errors, 1 warning)',
      '',
      'ESLint found too many warnings (maximum: 0).',
    ];
    expect(parseLogFailures(lines)).toMatchObject([
      { kind: 'lint', path: '/repo/a.ts', line: 1, column: 1, severity: 'warning' },
    ]);
  });

  it('ignores indented rows that follow no file header', () => {
    const lines = [
      'Done in 3.4s',
      '  12:7  error  not eslint  rule',
      'src/a.ts',
      '  1:1  error  x  y',
    ];
    expect(parseLogFailures(lines)).toEqual([]);
  });

  it('reads Windows file headers', () => {
    const lines = ['C:\\work\\repo\\src\\a.ts', '  2:3  error  Bad  no-bad'];
    expect(parseLogFailures(lines)).toMatchObject([
      { path: 'C:\\work\\repo\\src\\a.ts', line: 2, column: 3, message: 'Bad (no-bad)' },
    ]);
  });
});

describe('parseLogFailures: ESLint unix', () => {
  it('reads errors with rule ids and drops warnings', () => {
    const lines = [
      "/github/workspace/server/a.ts:12:7: 'x' is defined but never used. [Error/no-unused-vars]",
      '/github/workspace/server/a.ts:20:1: Unexpected console statement. [Warning/no-console]',
      '/github/workspace/server/b.ts:1:1: Parsing error: Unexpected token [Error]',
      '',
      '3 problems',
    ];
    expect(parseLogFailures(lines).map((f) => [f.path, f.line, f.column, f.message])).toEqual([
      ['/github/workspace/server/a.ts', 12, 7, "'x' is defined but never used. (no-unused-vars)"],
      ['/github/workspace/server/b.ts', 1, 1, 'Parsing error: Unexpected token'],
    ]);
  });

  it('reads Windows paths', () => {
    const lines = ['C:\\repo\\src\\a.ts:3:4: Bad thing. [Error/no-bad]'];
    expect(parseLogFailures(lines)).toMatchObject([
      { path: 'C:\\repo\\src\\a.ts', line: 3, column: 4, message: 'Bad thing. (no-bad)' },
    ]);
  });
});

describe('parseLogFailures: tsc', () => {
  it('reads the plain format with the TS code and continuation lines', () => {
    const lines = [
      '> agent-hub-server@2.31.0 typecheck',
      '> node ./node_modules/typescript/bin/tsc --noEmit',
      '',
      "finalize/ship-state.ts(42,7): error TS2322: Type 'string' is not assignable to type 'number'.",
      "index.ts(3,1): error TS2304: Cannot find name 'foo'.",
      "  Did you mean 'for'?",
      'npm error Lifecycle script `typecheck` failed with error:',
      'npm error code 2',
    ];
    const out = parseLogFailures(lines);
    expect(out.map((f) => [f.kind, f.path, f.line, f.column, f.message])).toEqual([
      [
        'typecheck',
        'finalize/ship-state.ts',
        42,
        7,
        "TS2322: Type 'string' is not assignable to type 'number'.",
      ],
      ['typecheck', 'index.ts', 3, 1, "TS2304: Cannot find name 'foo'.\nDid you mean 'for'?"],
    ]);
    expect(out[0].scripts).toEqual([
      {
        packageName: 'agent-hub-server',
        packageDir: null,
        command: 'node ./node_modules/typescript/bin/tsc --noEmit',
      },
    ]);
  });

  it('reads the pretty format with colors and skips the code frame', () => {
    const lines = [
      `${c(96, 'src/a.ts')}:${c(93, '5')}:${c(93, '3')} - ${c(91, 'error')}${c(90, ' TS2345: ')}Argument of type 'number' is not assignable.`,
      '',
      `${c(7, '5')}   foo(1);`,
      `${c(7, ' ')}   ${c(91, '~')}`,
      '',
      'Found 1 error in src/a.ts:5',
    ];
    expect(parseLogFailures(lines)).toMatchObject([
      {
        kind: 'typecheck',
        path: 'src/a.ts',
        line: 5,
        column: 3,
        message: "TS2345: Argument of type 'number' is not assignable.",
      },
    ]);
  });

  it('reads Windows paths and mixes with other log noise', () => {
    const lines = [
      '[info] starting',
      'C:\\repo\\src\\b.ts(1,2): error TS1005: ";" expected.',
      'Error: something unrelated',
      '    at Object.<anonymous> (/x/y.js:1:1)',
    ];
    expect(parseLogFailures(lines)).toMatchObject([
      { kind: 'typecheck', path: 'C:\\repo\\src\\b.ts', line: 1, column: 2 },
    ]);
  });

  it('drops a repeated error', () => {
    const line = "a.ts(1,1): error TS2304: Cannot find name 'x'.";
    expect(parseLogFailures([line, line])).toHaveLength(1);
  });

  it('clips long messages', () => {
    const out = parseLogFailures([`a.ts(1,1): error TS2322: ${'x'.repeat(5000)}`]);
    expect(out[0].message.length).toBeLessThanOrEqual(1000);
  });
});

const ROOTS = ['/github/workspace'];
const dirsOf = (command: string, start: string | null = '') =>
  shellCommands(command, start, ROOTS).map((c) => [c.dir, c.words[0]]);

describe('shellCommands', () => {
  it('gives each command the directory successive cds leave it in', () => {
    expect(dirsOf('cd server && npm run typecheck')).toEqual([['server', 'npm']]);
    expect(dirsOf('cd server && cd src && tsc')).toEqual([['server/src', 'tsc']]);
    expect(dirsOf('cd server && tsc && cd .. && eslint .')).toEqual([
      ['server', 'tsc'],
      ['', 'eslint'],
    ]);
    expect(dirsOf('cd src && tsc', 'packages/web')).toEqual([['packages/web/src', 'tsc']]);
    expect(dirsOf('npm run lint')).toEqual([['', 'npm']]);
  });

  it('reads multiline steps with newline-separated commands and comments', () => {
    expect(dirsOf('set -e\ncd server\ntsc --noEmit')).toEqual([
      ['', 'set'],
      ['server', 'tsc'],
    ]);
    expect(dirsOf('cd server\ncd src\ntsc --noEmit')).toEqual([['server/src', 'tsc']]);
    expect(dirsOf('# cd nowhere\n  cd server # cd also-nowhere\nnpm test')).toEqual([
      ['server', 'npm'],
    ]);
    expect(dirsOf('cd server \\\n  && tsc')).toEqual([['server', 'tsc']]);
  });

  it('follows shell word rules', () => {
    expect(dirsOf('cd \'a b\' && cd "c\\"d" && cd e\\ f && tsc')).toEqual([['a b/c"d/e f', 'tsc']]);
    expect(dirsOf('FOO=1 cd server && tsc')).toEqual([['server', 'tsc']]);
    expect(dirsOf('cd -P -- server && tsc')).toEqual([['server', 'tsc']]);
    expect(dirsOf('echo cd nowhere && npm run cd')).toEqual([
      ['', 'echo'],
      ['', 'npm'],
    ]);
  });

  it('puts back the directory a subshell started in', () => {
    expect(dirsOf('(cd server && npm ci) && tsc --noEmit')).toEqual([
      ['server', 'npm'],
      ['', 'tsc'],
    ]);
    expect(dirsOf('cd a && (cd b && x) && cd c && y')).toEqual([
      ['a/b', 'x'],
      ['a/c', 'y'],
    ]);
  });

  it('loses track on cds it cannot resolve or that leave the repo, until an absolute cd back in', () => {
    for (const cmd of [
      'cd "$ROOT/server" && tsc',
      'cd $(git rev-parse --show-toplevel) && tsc',
      'cd ~/x && tsc',
      'cd && tsc',
      'cd - && tsc',
      'pushd server && popd && tsc',
      'cd .. && tsc',
      'cd /tmp && tsc',
    ]) {
      expect(dirsOf(cmd)).toEqual([[null, 'tsc']]);
    }
    expect(dirsOf('cd /tmp && cd /github/workspace/a && tsc')).toEqual([['a', 'tsc']]);
  });
});

describe('placeLogPath', () => {
  const none = { kind: 'typecheck' as const, scripts: [] };
  const npm = (packageName: string, command: string | null, packageDir: string | null = null) => ({
    packageName,
    packageDir,
    command,
  });
  const files = new Set([
    'index.ts',
    'server/index.ts',
    'server/src/index.ts',
    'client/src/App.tsx',
    'packages/web/src/a.ts',
    'src/a.ts',
  ]);
  const ctx: PathContext = {
    roots: ['/home/u/worktree', '/github/workspace'],
    stepCommand: 'tsc --noEmit',
    exists: (p) => files.has(p),
  };
  const step = (stepCommand: string, p = 'index.ts') =>
    placeLogPath(p, none, { ...ctx, stepCommand });

  it('makes absolute runner paths repo-relative', () => {
    expect(placeLogPath('/github/workspace/server/index.ts', none, ctx)).toBe('server/index.ts');
    expect(placeLogPath('/home/u/worktree/client/src/App.tsx', none, ctx)).toBe(
      'client/src/App.tsx',
    );
  });

  it('drops absolute paths outside the repo', () => {
    expect(placeLogPath('/usr/lib/node_modules/x.d.ts', none, ctx)).toBeNull();
    expect(placeLogPath('/github/workspace-other/a.ts', none, ctx)).toBeNull();
  });

  it('drops relative paths that climb out of the repo', () => {
    expect(placeLogPath('../../etc/passwd', none, { ...ctx, exists: undefined })).toBeNull();
  });

  it('places a step diagnostic in the directory its producer ran in', () => {
    expect(step('tsc --noEmit')).toBe('index.ts');
    expect(step('cd server && tsc --noEmit')).toBe('server/index.ts');
    expect(step('cd server && cd src && tsc')).toBe('server/src/index.ts');
    expect(step('set -e\ncd server\ncd src\ntsc --noEmit')).toBe('server/src/index.ts');
    // A completed subshell does not move tsc out of the root.
    expect(step('(cd server && npm ci) && tsc --noEmit')).toBe('index.ts');
    expect(step('cd server && npm ci && cd .. && tsc')).toBe('index.ts');
  });

  it('leaves the location unset when the producer directory is unknown or ambiguous', () => {
    expect(step('cd $DIR && tsc')).toBeNull();
    // Two tsc runs in directories that both hold index.ts.
    expect(step('tsc && cd server && tsc')).toBeNull();
    // Only one of them holds the file: unambiguous.
    expect(step('tsc && cd client && tsc', 'src/App.tsx')).toBe('client/src/App.tsx');
    expect(step('cd server && tsc', 'nowhere.ts')).toBeNull();
  });

  it('places a script diagnostic from the script command, run in its package', () => {
    const pkgs = new Map([
      ['root', ''],
      ['web', 'packages/web'],
    ]);
    const script = (scriptCommand: string | null, packageName: string, p = 'index.ts') =>
      placeLogPath(
        p,
        { ...none, scripts: [npm(packageName, scriptCommand)] },
        { ...ctx, stepCommand: 'npm run typecheck', packageDirs: pkgs },
      );
    // The script's own cd wins over its package directory and the step command.
    expect(script('cd server && tsc --noEmit', 'root')).toBe('server/index.ts');
    expect(script('cd src && tsc', 'web', 'a.ts')).toBe('packages/web/src/a.ts');
    expect(script('tsc', 'web', 'src/a.ts')).toBe('packages/web/src/a.ts');
    expect(script(null, 'web', 'src/a.ts')).toBe('packages/web/src/a.ts');
    // A package that cannot be found leaves the location unset.
    expect(script('tsc', 'missing')).toBeNull();
    // pnpm names the package directory itself.
    expect(
      placeLogPath(
        'src/App.tsx',
        { ...none, scripts: [npm('web2', 'tsc', '/github/workspace/client')] },
        ctx,
      ),
    ).toBe('client/src/App.tsx');
  });

  it('weighs a script against step commands that run the tool directly', () => {
    const pkgs = new Map([['root', '']]);
    const after = (scriptCommand: string, stepCommand: string) =>
      placeLogPath(
        'index.ts',
        { ...none, scripts: [npm('root', scriptCommand)] },
        { ...ctx, stepCommand, packageDirs: pkgs },
      );
    // The script ran no tsc: the direct tsc printed it.
    expect(after('echo ready', 'npm run prepare; cd server && tsc --noEmit')).toBe(
      'server/index.ts',
    );
    expect(
      after('echo ready', 'npm run prepare\ncd server\nnode ../node_modules/typescript/bin/tsc'),
    ).toBe('server/index.ts');
    // Both ran tsc where an index.ts exists: ambiguous.
    expect(after('tsc', 'npm run typecheck; cd server && tsc')).toBeNull();
    // The step only runs the script: the script decides.
    expect(after('cd server && tsc', 'npm run typecheck')).toBe('server/index.ts');
  });

  it('keeps a parent script as a source after a nested script it ran', () => {
    const pkgs = new Map([
      ['root', ''],
      ['client', 'client'],
    ]);
    const withClient = {
      ...ctx,
      exists: (p: string) => p === 'index.ts' || p === 'client/index.ts',
    };
    const place = (scripts: ReturnType<typeof npm>[]) =>
      placeLogPath(
        'index.ts',
        { ...none, scripts },
        { ...withClient, stepCommand: 'npm run typecheck', packageDirs: pkgs },
      );
    // The root script's tsc printed it after client's prepare echoed and returned.
    expect(
      place([
        npm('root', 'npm --prefix client run prepare; tsc --noEmit'),
        npm('client', 'echo ready'),
      ]),
    ).toBe('index.ts');
    // Nothing runs tsc: every command but script runs counts, and both files exist.
    expect(
      place([
        npm('root', 'npm --prefix client run prepare; ./check.sh'),
        npm('client', 'echo ready'),
      ]),
    ).toBeNull();
    // Both scripts run tsc where an index.ts exists: ambiguous.
    expect(place([npm('root', 'npm --prefix client run x; tsc'), npm('client', 'tsc')])).toBeNull();
  });

  it('places a tool a package manager runs in place in that directory, not the root', () => {
    for (const cmd of [
      'cd server && npm exec -- tsc --noEmit',
      'cd server && npx tsc --noEmit',
      'cd server && pnpm exec tsc',
      'cd server && yarn tsc --noEmit',
      'cd server && bunx tsc',
      'pnpm -C server exec tsc',
      'pnpm --dir=server exec tsc',
      'yarn --cwd server tsc',
      'npm ci && cd server && npm exec tsc',
    ]) {
      expect([cmd, step(cmd)]).toEqual([cmd, 'server/index.ts']);
    }
    expect(step('yarn tsc')).toBe('index.ts');
    // npm --prefix moves a script's package, not where npm exec runs.
    expect(step('npm --prefix server exec tsc')).toBeNull();
  });

  it('never counts a package-manager script run as the producer', () => {
    const pkgs = new Map([['root', '']]);
    expect(
      placeLogPath(
        'index.ts',
        { ...none, scripts: [npm('root', 'cd server && npm run typecheck'), npm('server', 'tsc')] },
        {
          ...ctx,
          stepCommand: 'npm run typecheck',
          packageDirs: new Map([...pkgs, ['server', 'server']]),
        },
      ),
    ).toBe('server/index.ts');
  });

  it('uses the only candidate when the checkout cannot be read, and none when there are several', () => {
    const blind = { ...ctx, exists: undefined };
    expect(placeLogPath('./index.ts', none, { ...blind, stepCommand: 'cd server && tsc' })).toBe(
      'server/index.ts',
    );
    expect(
      placeLogPath('index.ts', none, { ...blind, stepCommand: 'tsc; cd server && tsc' }),
    ).toBeNull();
  });

  it('prefers the producer command over other commands of the step', () => {
    expect(step('cd server && npm ci && cd .. && npx tsc --noEmit')).toBe('index.ts');
    const lint = { ...none, kind: 'lint' as const };
    expect(
      placeLogPath('index.ts', lint, { ...ctx, stepCommand: 'tsc; cd server && eslint .' }),
    ).toBe('server/index.ts');
  });

  it('handles Windows roots and paths case-insensitively on the drive', () => {
    expect(
      placeLogPath('c:\\Work\\Repo\\src\\a.ts', none, {
        roots: ['C:\\Work\\Repo'],
        stepCommand: '',
      }),
    ).toBe('src/a.ts');
  });
});

describe('logFailuresFromStepOutput', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'log-failures-'));
    const write = (rel: string, body = ''): void => {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), body);
    };
    write('package.json', JSON.stringify({ name: 'agent-hub' }));
    write('server/package.json', JSON.stringify({ name: 'agent-hub-server' }));
    write('server/index.ts');
    write('client/package.json', JSON.stringify({ name: 'agent-hub-client' }));
    write('client/index.ts');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('finds package directories by name', () => {
    expect(findPackageDirs(root)).toEqual(
      new Map([
        ['agent-hub', ''],
        ['agent-hub-client', 'client'],
        ['agent-hub-server', 'server'],
      ]),
    );
  });

  it('places tsc paths from a workspace script in the package that printed them', () => {
    const lines = [
      '> agent-hub@1.0.0 typecheck:client',
      '> cd client && npm run typecheck',
      '',
      '> agent-hub-client@1.0.0 typecheck',
      '> tsc --noEmit',
      '',
      "index.ts(1,1): error TS2304: Cannot find name 'x'.",
      '/github/workspace/server/index.ts',
      "  2:3  error  'y' is not defined  no-undef",
      "/opt/elsewhere/z.ts(1,1): error TS2304: Cannot find name 'z'.",
    ];
    expect(
      logFailuresFromStepOutput({ lines, run: 'npm run typecheck', worktreePath: root }),
    ).toEqual([
      {
        kind: 'typecheck',
        file: 'client/index.ts',
        line: 1,
        column: 1,
        message: "TS2304: Cannot find name 'x'.",
      },
      {
        kind: 'lint',
        file: 'server/index.ts',
        line: 2,
        column: 3,
        message: "'y' is not defined (no-undef)",
      },
      {
        kind: 'typecheck',
        file: null,
        line: null,
        column: null,
        message: "/opt/elsewhere/z.ts:1:1: TS2304: Cannot find name 'z'.",
      },
    ]);
  });

  it('keeps the same diagnostic printed by two packages as two failures', () => {
    const lines = [
      '> agent-hub-server@1.0.0 typecheck',
      '> tsc --noEmit',
      '',
      "index.ts(1,1): error TS2304: Cannot find name 'x'.",
      '',
      '> agent-hub-client@1.0.0 typecheck',
      '> tsc --noEmit',
      '',
      "index.ts(1,1): error TS2304: Cannot find name 'x'.",
      "index.ts(1,1): error TS2304: Cannot find name 'x'.",
    ];
    expect(
      logFailuresFromStepOutput({ lines, run: 'npm run typecheck', worktreePath: root }).map(
        (f) => f.file,
      ),
    ).toEqual(['server/index.ts', 'client/index.ts']);
  });

  it("places a root script's cd output in the cd directory when the root has the same file", () => {
    writeFileSync(join(root, 'index.ts'), '');
    const lines = [
      '> agent-hub@1.0.0 typecheck:server',
      '> cd server && tsc --noEmit',
      '',
      "index.ts(1,1): error TS2304: Cannot find name 'x'.",
    ];
    expect(
      logFailuresFromStepOutput({ lines, run: 'npm run typecheck', worktreePath: root }),
    ).toMatchObject([{ file: 'server/index.ts' }]);
  });

  it('keeps an unplaced failure, with its path in the message, within the message cap', () => {
    const lines = [`/opt/${'d/'.repeat(800)}x.ts(1,1): error TS2322: ${'y'.repeat(2000)}`];
    const [f] = logFailuresFromStepOutput({ lines, run: 'tsc', worktreePath: root });
    expect(f.file).toBeNull();
    expect(f.message.startsWith('/opt/d/')).toBe(true);
    expect(f.message.length).toBeLessThanOrEqual(LOG_FAILURE_MESSAGE_MAX);
  });

  it('places output of a step that cds twice before running tsc', () => {
    mkdirSync(join(root, 'server/src'), { recursive: true });
    writeFileSync(join(root, 'server/src/index.ts'), '');
    const lines = ["index.ts(1,1): error TS2304: Cannot find name 'x'."];
    expect(
      logFailuresFromStepOutput({ lines, run: 'cd server && cd src && tsc', worktreePath: root }),
    ).toMatchObject([{ file: 'server/src/index.ts' }]);
  });

  it('places output of a multiline step that cds on separate lines, past same-named files', () => {
    mkdirSync(join(root, 'server/src'), { recursive: true });
    writeFileSync(join(root, 'server/src/index.ts'), '');
    writeFileSync(join(root, 'index.ts'), '');
    const lines = ["index.ts(1,1): error TS2304: Cannot find name 'x'."];
    for (const run of [
      'set -e\ncd server\ncd src\ntsc --noEmit',
      'cd server\n# typecheck the sources\ncd src\ntsc --noEmit',
    ]) {
      expect(logFailuresFromStepOutput({ lines, run, worktreePath: root })).toMatchObject([
        { file: 'server/src/index.ts' },
      ]);
    }
    expect(
      logFailuresFromStepOutput({ lines, run: 'set -e\ncd server\ntsc', worktreePath: root }),
    ).toMatchObject([{ file: 'server/index.ts' }]);
  });

  it('places root tsc output in the root after a completed subshell cd', () => {
    writeFileSync(join(root, 'index.ts'), '');
    const lines = ["index.ts(1,1): error TS2304: Cannot find name 'x'."];
    expect(
      logFailuresFromStepOutput({
        lines,
        run: '(cd server && npm ci) && tsc --noEmit',
        worktreePath: root,
      }),
    ).toMatchObject([{ file: 'index.ts', line: 1, column: 1 }]);
  });

  it('places tsc run directly after a finished npm script in the step directory, not the package', () => {
    writeFileSync(join(root, 'index.ts'), '');
    const lines = [
      '> agent-hub@1.0.0 prepare',
      '> echo ready',
      '',
      'ready',
      "index.ts(1,1): error TS2304: Cannot find name 'x'.",
    ];
    expect(
      logFailuresFromStepOutput({
        lines,
        run: 'npm run prepare; cd server && tsc --noEmit',
        worktreePath: root,
      }),
    ).toMatchObject([{ file: 'server/index.ts', line: 1, column: 1 }]);
  });

  it('leaves the location unset when a script tsc and a direct tsc could both have printed it', () => {
    writeFileSync(join(root, 'index.ts'), '');
    const lines = [
      '> agent-hub@1.0.0 typecheck',
      '> tsc --noEmit',
      '',
      "index.ts(1,1): error TS2304: Cannot find name 'x'.",
    ];
    expect(
      logFailuresFromStepOutput({
        lines,
        run: 'npm run typecheck; cd server && tsc --noEmit',
        worktreePath: root,
      }),
    ).toMatchObject([{ file: null, line: null, column: null }]);
  });

  it('places a root script tsc error after a nested npm script returned', () => {
    writeFileSync(join(root, 'index.ts'), '');
    const lines = [
      '> agent-hub@1.0.0 typecheck',
      '> npm --prefix client run prepare; tsc --noEmit',
      '',
      '> agent-hub-client@1.0.0 prepare',
      '> echo ready',
      '',
      'ready',
      "index.ts(1,1): error TS2304: Cannot find name 'x'.",
    ];
    expect(
      logFailuresFromStepOutput({ lines, run: 'npm run typecheck', worktreePath: root }),
    ).toMatchObject([{ file: 'index.ts', line: 1, column: 1 }]);
  });

  it('places tsc run through npm exec after a cd, past a same-named root file', () => {
    writeFileSync(join(root, 'index.ts'), '');
    const lines = ["index.ts(1,1): error TS2304: Cannot find name 'x'."];
    expect(
      logFailuresFromStepOutput({
        lines,
        run: 'cd server && npm exec -- tsc --noEmit',
        worktreePath: root,
      }),
    ).toMatchObject([{ file: 'server/index.ts', line: 1, column: 1 }]);
  });

  it('returns nothing for output without ESLint or tsc errors', () => {
    const lines = ['FAIL src/a.test.ts', 'Error: expected 1 to be 2'];
    expect(logFailuresFromStepOutput({ lines, run: 'npm test', worktreePath: root })).toEqual([]);
  });
});
