// Re-runs only the agent guardrail rules with inline config ignored. A comment
// such as `/* eslint-disable */` at the top of a file, or one that also names
// agent-guardrails/no-guardrail-disable, suppresses the guard's own report in
// the normal lint pass. Here no comment can switch anything off.
import { ESLint } from 'eslint';
import tseslint from 'typescript-eslint';
import { fileURLToPath } from 'url';
import path from 'path';
import { agentGuardrails, GUARDRAIL_FILES } from '../eslint-rules/agent-guardrails.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const GUARDRAIL_TARGETS = ['client/src', 'mobile/src', 'shared', 'server'];

export function createStrictGuardrailLinter(cwd = root) {
  return new ESLint({
    cwd,
    allowInlineConfig: false,
    errorOnUnmatchedPattern: false,
    warnIgnored: false,
    overrideConfigFile: true,
    overrideConfig: [
      {
        ignores: [
          '**/node_modules/',
          '**/*.generated.ts',
          'server/provisioning/templates/*/files/',
        ],
      },
      {
        files: GUARDRAIL_FILES,
        languageOptions: {
          ecmaVersion: 'latest',
          sourceType: 'module',
          parser: tseslint.parser,
          parserOptions: { ecmaFeatures: { jsx: true } },
        },
      },
      ...agentGuardrails,
    ],
  });
}

/**
 * Strict-lints whatever eslint was asked to lint. Positional arguments go to
 * ESLint unchanged so it expands globs and directories exactly as the normal
 * pass did; only files in the guardrail targets match the config. Flags are
 * dropped, and a flag value that is not a path is an unmatched pattern, which
 * is ignored.
 */
export async function runStrictGuardrails(args, cwd = root) {
  const patterns = args.filter((a) => !a.startsWith('-'));
  const eslint = createStrictGuardrailLinter(cwd);
  const results = await eslint.lintFiles(patterns.length > 0 ? patterns : GUARDRAIL_TARGETS);
  return { eslint, results };
}

async function main() {
  const { eslint, results } = await runStrictGuardrails(process.argv.slice(2), process.cwd());
  const formatter = await eslint.loadFormatter('stylish');
  const output = await formatter.format(results);
  if (output) console.log(output);
  const errors = results.reduce((n, r) => n + r.errorCount, 0);
  process.exit(errors > 0 ? 1 : 0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
