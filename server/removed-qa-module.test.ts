/**
 * QA tests only the environments Finalize and the readiness check start. The
 * module that tested deployed servers and session previews is gone; this fails
 * when a part of it comes back.
 */
import { readFileSync, readdirSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { expect, it } from 'vitest';

const SERVER = path.dirname(fileURLToPath(import.meta.url));
const sources = (readdirSync(SERVER, { recursive: true }) as string[])
  .map((f) => f.split(path.sep).join('/'))
  .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.includes('node_modules/'));

it('has no module of it', () => {
  const gone =
    /(^|\/)qa(-(auto-rerun|release-sweeps?|session-runs|findings|troubleshoot|authoring))?(\.openapi)?\.ts$/;
  expect(sources.filter((f) => gone.test(f))).toEqual([]);
});

it('serves no route of it, apart from the answers for old mobile apps', () => {
  const gone =
    /\/qa\/(plans(\/[:{]\w+}?)?['"`]|settings|release-sweeps)|\/qa-request|\/(sign-off|authoring-session|troubleshoot|override)['"`]/;
  const found = sources
    .filter((f) => f.startsWith('routes/') || f === 'index.ts')
    .filter((f) => gone.test(readFileSync(path.join(SERVER, f), 'utf8')));
  expect(found).toEqual(['routes/qa-gone.ts']);
});

it('starts QA runs only from Finalize and the readiness check', () => {
  const launches = sources.filter((f) =>
    /import [^;]*\blaunchQaRun\b|function launchQaRun\b/.test(
      readFileSync(path.join(SERVER, f), 'utf8'),
    ),
  );
  expect(launches.sort()).toEqual([
    'finalize/qa-environment-session.ts',
    'finalize/qa-phase.ts',
    'qa-readiness.ts',
    'qa-run-launch.ts',
  ]);
});
