import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { ESLint } from 'eslint';
import tseslint from 'typescript-eslint';
import { readFileSync, mkdtempSync, mkdirSync, copyFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';
import path from 'path';
import {
  ZERO_DELAY_TIMER_MESSAGE,
  CLIENT_TO_SERVER_MESSAGE,
  SHARED_TO_PACKAGE_MESSAGE,
  RESTRICTED_DISABLE_MESSAGE,
  BLANKET_DISABLE_MESSAGE,
  REAL_CLI_IN_TEST_MESSAGE,
  HARDCODED_CLI_PATH_MESSAGE,
  RAW_DOCKER_EXEC_MESSAGE,
  ORG_LOOKUP_MESSAGE,
  agentGuardrailsPlugin,
  orgLookupBaseline,
} from './agent-guardrails.js';
import {
  createStrictGuardrailLinter,
  runStrictGuardrails,
  GUARDRAIL_TARGETS,
} from '../scripts/check-agent-guardrails.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const fixture = (name) => readFileSync(path.join(here, 'fixtures', name), 'utf8');

// Fixtures live outside the lint globs; lintText places them at a virtual path
// inside the package they stand in for, so the real eslint.config.js applies.
const repoLinter = new ESLint({ cwd: root });

async function lint(linter, name, filePath) {
  const [result] = await linter.lintText(fixture(name), { filePath: path.join(root, filePath) });
  return result.messages.filter((m) => m.severity === 2).map((m) => [m.line, m.ruleId, m.message]);
}

const disableMessage = (rule) => RESTRICTED_DISABLE_MESSAGE.replace('{{rule}}', rule);

describe('agent guardrails', () => {
  it('flags literal-0 and missing-delay setTimeout in component files only', async () => {
    const rule = 'agent-guardrails/no-zero-delay-timer';
    expect(
      await lint(repoLinter, 'zero-delay-timer.tsx', 'client/src/components/Example.tsx'),
    ).toEqual([
      [2, rule, ZERO_DELAY_TIMER_MESSAGE],
      [3, rule, ZERO_DELAY_TIMER_MESSAGE],
      [4, rule, ZERO_DELAY_TIMER_MESSAGE],
    ]);
    expect(
      await lint(repoLinter, 'zero-delay-timer.tsx', 'mobile/src/screens/Example.tsx'),
    ).toHaveLength(3);
    expect(await lint(repoLinter, 'zero-delay-timer.tsx', 'client/src/utils/example.ts')).toEqual(
      [],
    );
  });

  it('stops client and mobile from importing server code', async () => {
    const expected = [
      [
        1,
        'no-restricted-imports',
        `'../../../server/types' import is restricted from being used by a pattern. ${CLIENT_TO_SERVER_MESSAGE}`,
      ],
    ];
    expect(
      await lint(repoLinter, 'client-imports-server.tsx', 'client/src/components/Example.tsx'),
    ).toEqual(expected);
    expect(
      await lint(repoLinter, 'client-imports-server.tsx', 'mobile/src/screens/Example.tsx'),
    ).toEqual(expected);
  });

  it('stops shared from importing client, mobile or server', async () => {
    expect(await lint(repoLinter, 'shared-imports-package.ts', 'shared/utils/example.ts')).toEqual([
      [
        1,
        'no-restricted-imports',
        `'../../client/src/utils/api' import is restricted from being used by a pattern. ${SHARED_TO_PACKAGE_MESSAGE}`,
      ],
      [
        2,
        'no-restricted-imports',
        `'../../server/db.js' import is restricted from being used by a pattern. ${SHARED_TO_PACKAGE_MESSAGE}`,
      ],
    ]);
  });

  it('reports an eslint-disable that names a guardrail rule', async () => {
    expect(
      await lint(repoLinter, 'guardrail-disable.tsx', 'client/src/components/Example.tsx'),
    ).toEqual([
      [
        2,
        'agent-guardrails/no-guardrail-disable',
        disableMessage('agent-guardrails/no-zero-delay-timer'),
      ],
    ]);
  });

  it('catches a comment that suppresses the guard itself in the strict pass', async () => {
    // The normal pass is fooled: a blanket disable also hides the guard's report.
    expect(
      await lint(repoLinter, 'self-suppressing-disable.tsx', 'client/src/components/Example.tsx'),
    ).toEqual([]);
    expect(
      await lint(
        createStrictGuardrailLinter(root),
        'self-suppressing-disable.tsx',
        'client/src/components/Example.tsx',
      ),
    ).toEqual([
      [1, 'agent-guardrails/no-guardrail-disable', BLANKET_DISABLE_MESSAGE],
      [3, 'agent-guardrails/no-zero-delay-timer', ZERO_DELAY_TIMER_MESSAGE],
    ]);
  });

  it('stops server tests from spawning a real agent CLI', async () => {
    const rule = 'agent-guardrails/no-real-cli-in-tests';
    const msg = (bin) => REAL_CLI_IN_TEST_MESSAGE.replace(/\{\{bin\}\}/g, bin);
    const expected = [
      [3, rule, msg('claude')],
      [4, rule, msg('codex')],
      [5, rule, msg('cursor-agent')],
    ];
    expect(await lint(repoLinter, 'real-cli-in-test.ts', 'server/foo.test.ts')).toEqual(expected);
    expect(await lint(repoLinter, 'real-cli-in-test.ts', 'server/test/helpers.ts')).toEqual(
      expected,
    );
  });

  describe('no-real-cli-in-tests and mocks', () => {
    const rule = 'agent-guardrails/no-real-cli-in-tests';
    const msg = (bin) => REAL_CLI_IN_TEST_MESSAGE.replace(/\{\{bin\}\}/g, bin);

    it('reports a direct CLI spawn under any mock style, passes assertions on the mock', async () => {
      // Line 9: factory mock. Line 10: spy mock. Line 14: importOriginal
      // passthrough via doMock. Lines 18-21 (code under test spawns, the test
      // asserts) report nothing.
      const expected = [
        [9, rule, msg('claude')],
        [10, rule, msg('codex')],
        [14, rule, msg('gemini')],
      ];
      expect(await lint(repoLinter, 'mocked-cli-in-test.ts', 'server/foo.test.ts')).toEqual(
        expected,
      );
      expect(
        await lint(
          createStrictGuardrailLinter(root),
          'mocked-cli-in-test.ts',
          'server/foo.test.ts',
        ),
      ).toEqual(expected);
    });

    it('resolves each call to the module it was loaded from', async () => {
      // Line 8: local helper. Line 10: regex exec. Everything loaded from
      // child_process or execa, by import, alias, namespace, require or
      // dynamic import, is reported.
      expect(await lint(repoLinter, 'spawn-bindings-in-test.ts', 'server/foo.test.ts')).toEqual([
        [11, rule, msg('claude')],
        [12, rule, msg('muse')],
        [13, rule, msg('grok')],
        [15, rule, msg('codex')],
        [17, rule, msg('gemini')],
        [19, rule, msg('claude')],
      ]);
    });
  });

  it('keeps agent CLI binary paths in server/config.ts', async () => {
    const rule = 'agent-guardrails/no-hardcoded-cli-path';
    const msg = (bin, value) =>
      HARDCODED_CLI_PATH_MESSAGE.replace('{{bin}}', bin).replace('{{value}}', value);
    expect(await lint(repoLinter, 'hardcoded-cli-path.ts', 'server/engines/example.ts')).toEqual([
      [2, rule, msg('claude', '/usr/local/bin/claude')],
      [3, rule, msg('grok', '~/.local/bin/grok')],
      [4, rule, msg('gemini', 'gemini')],
    ]);
    expect(await lint(repoLinter, 'hardcoded-cli-path.ts', 'server/config.ts')).toEqual([]);
    // Test files get the spawn rule instead, so the path literals pass there.
    expect(
      (await lint(repoLinter, 'hardcoded-cli-path.ts', 'server/example.test.ts')).map((m) => m[1]),
    ).toEqual(['agent-guardrails/no-real-cli-in-tests']);
  });

  it('keeps failed docker calls from showing their command line', async () => {
    const rule = 'agent-guardrails/no-raw-docker-exec';
    expect(await lint(repoLinter, 'raw-docker-exec.ts', 'server/preview/example.ts')).toEqual([
      [4, rule, RAW_DOCKER_EXEC_MESSAGE],
      [5, rule, RAW_DOCKER_EXEC_MESSAGE],
    ]);
    expect(await lint(repoLinter, 'raw-docker-exec.ts', 'server/docker-cli.ts')).toEqual([]);
  });

  describe('no-org-lookup-after-await', () => {
    const rule = 'agent-guardrails/no-org-lookup-after-await';
    const file = 'org-lookup-after-await.ts';
    const lines = async (linter, at) =>
      (await lint(linter, file, at)).filter((m) => m[1] === rule).map((m) => m[0]);

    it('reports each lookup that another organization can answer', async () => {
      const found = await lint(repoLinter, file, 'server/preview/example.ts');
      const message = (name) =>
        ORG_LOOKUP_MESSAGE.replace('{{name}}', name)
          .replace('{{found}}', '15')
          .replace('{{allowed}}', '0');
      expect(found).toEqual([
        [12, rule, message('getDb')],
        [13, rule, message('getStmts')],
        [14, rule, message('currentDbHandle')],
        [15, rule, message('getActiveOrgId')],
        [20, rule, message('getDb')],
        [25, rule, message('getDb')],
        [28, rule, message('getDb')],
        [34, rule, message('getDb')],
        [38, rule, message('getDb')],
        [39, rule, message('getActiveOrgId')],
        [44, rule, message('getDb')],
        [50, rule, message('getDb')],
        [61, rule, message('getDb')],
        [69, rule, message('getDb')],
        [77, rule, message('orgBroadcast')],
      ]);
      expect(await lines(createStrictGuardrailLinter(root), 'server/preview/example.ts')).toEqual(
        found.map((m) => m[0]),
      );
    });

    it('reports a lookup exactly where control may reach it from a wait', async () => {
      const name = 'org-lookup-control-flow.ts';
      const late = fixture(name)
        .split('\n')
        .flatMap((text, i) => (text.endsWith('// late') ? [i + 1] : []));
      const found = await lint(repoLinter, name, 'server/preview/example.ts');
      expect(found.filter((m) => m[1] === rule).map((m) => m[0])).toEqual(late);
    });

    it('leaves tests, fixture seeds and other packages alone', async () => {
      for (const at of ['server/a.test.ts', 'server/preview-fixture/a.ts', 'shared/utils/a.ts']) {
        expect(await lines(repoLinter, at)).toEqual([]);
      }
    });

    it('allows a file its number in the baseline, and reports all of them above it', async () => {
      const [listed, { allowed }] = Object.entries(orgLookupBaseline())[0];
      const one = (n) => `await wait(); getDb(); //${n}\n`;
      const lintLookups = async (n) => {
        const calls = Array.from({ length: n }, (_, i) => one(i)).join('');
        const code = `import { getDb } from './db.js';\nexport async function f(wait) {\n${calls}}\n`;
        const [result] = await repoLinter.lintText(code, { filePath: path.join(root, listed) });
        return result.messages.filter((m) => m.ruleId === rule).length;
      };
      expect(await lintLookups(allowed)).toBe(0);
      expect(await lintLookups(allowed + 1)).toBe(allowed + 1);
    });

    it('has no room in the baseline: lower a number after fixing a lookup', async () => {
      const linter = new ESLint({
        cwd: root,
        allowInlineConfig: false,
        overrideConfigFile: true,
        overrideConfig: {
          files: ['server/**/*.ts'],
          languageOptions: { parser: tseslint.parser },
          plugins: { 'agent-guardrails': agentGuardrailsPlugin },
          rules: { [rule]: ['error', { ignoreBaseline: true }] },
        },
      });
      const baseline = orgLookupBaseline();
      const results = await linter.lintFiles(Object.keys(baseline));
      const found = results.map((r) => [
        path.relative(root, r.filePath).split(path.sep).join('/'),
        r.messages.length,
      ]);
      expect(Object.fromEntries(found)).toEqual(
        Object.fromEntries(Object.entries(baseline).map(([name, { allowed }]) => [name, allowed])),
      );
    }, 60_000);
  });

  it('applies the new server rules in the strict pass too', async () => {
    const strict = createStrictGuardrailLinter(root);
    expect(await lint(strict, 'real-cli-in-test.ts', 'server/foo.test.ts')).toHaveLength(3);
    expect(await lint(strict, 'hardcoded-cli-path.ts', 'server/engines/example.ts')).toHaveLength(
      3,
    );
  });

  describe('strict pass over the paths the normal lint got', () => {
    // A scratch repo layout, so real files exist for globs and directories.
    let cwd;
    beforeAll(() => {
      cwd = mkdtempSync(path.join(tmpdir(), 'guardrails-'));
      mkdirSync(path.join(cwd, 'client/src/components'), { recursive: true });
      mkdirSync(path.join(cwd, 'server'), { recursive: true });
      copyFileSync(
        path.join(here, 'fixtures', 'self-suppressing-disable.tsx'),
        path.join(cwd, 'client/src/components/Example.tsx'),
      );
      copyFileSync(
        path.join(here, 'fixtures', 'zero-delay-timer.tsx'),
        path.join(cwd, 'server/example.tsx'),
      );
    });
    afterAll(() => rmSync(cwd, { recursive: true, force: true }));

    const errorsFor = async (args) => {
      const { results } = await runStrictGuardrails(args, cwd);
      return results.flatMap((r) =>
        r.messages.map((m) => `${path.relative(cwd, r.filePath)}:${m.line} ${m.ruleId}`),
      );
    };
    const expected = [
      'client/src/components/Example.tsx:1 agent-guardrails/no-guardrail-disable',
      'client/src/components/Example.tsx:3 agent-guardrails/no-zero-delay-timer',
    ];

    it.each([
      [['.']],
      [[]],
      [['--fix', 'client/src/**/*.tsx']],
      [['--format', 'json', 'client']],
      [[path.join('client/src/components/Example.tsx')]],
    ])('eslint args %j', async (args) => {
      expect(await errorsFor(args)).toEqual(expected);
    });

    it('lints nothing outside the guardrail targets', async () => {
      expect(await errorsFor(['server/**/*.tsx'])).toEqual([]);
    });
  });
});
