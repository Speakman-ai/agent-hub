import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { ESLint } from 'eslint';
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
