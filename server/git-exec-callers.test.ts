/**
 * Git started from the Hub's own process blocks every session while it starts
 * (see git-exec.ts), so production code starts it with `execGit`.
 */
import { execFileSync } from 'child_process';
import { readFileSync } from 'fs';
import path from 'path';
import ts from 'typescript';

/** Direct starts that stay, by file: how many, and why. */
const DIRECT: Record<string, [count: number, reason: string]> = {
  'git-host/smart-http.ts': [2, 'streams packs between git and the HTTP client'],
  'native-pr/revert.ts': [1, 'writes a patch of up to megabytes to stdin'],
  'provisioning/github.ts': [5, 'streams output to the setup log; once per new project'],
  'routes/misc.ts': [1, 'once at startup, before the helper runs'],
  'routes/projects.ts': [1, 'streams clone progress to the page'],
  'security-audit/repo-export.ts': [1, 'pipes an archive into tar'],
  'session-retarget.ts': [1, 'pipes one git into another; only for a retargeted session'],
};

/** Functions that hand `git` to `execGit`. */
const FORWARDERS: Record<string, string> = {
  'finalize/branch-facts.ts': 'execGit',
  'finalize/origin-guard.ts': 'execGit',
  'finalize/pre-push-hook.ts': 'execGit',
  'finalize/push-and-create-pr.ts': 'execGit',
  'finalize/push-and-create-pr-agenthub.ts': 'execGit',
  'desktop-runner/session-move.ts': 'execGit',
  'github-remote-owner.ts': 'exec',
};

const NOT_PRODUCTION =
  /\.test\.ts$|^(test|scripts|preview-fixture|default-skills|security-audit\/rules)\//;

/** Lines that start git: `f('git', ...)`, or a shell command beginning with git. */
function directStarts(source: string, forwarder?: string): number[] {
  const file = ts.createSourceFile('x.ts', source, ts.ScriptTarget.Latest, true);
  const lines: number[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.arguments[0]) {
      const callee = node.expression.getText();
      const first = node.arguments[0];
      const text = ts.isStringLiteralLike(first)
        ? first.text
        : ts.isTemplateExpression(first)
          ? first.head.text
          : '';
      const shell = /^git\s/.test(text) && /(^|\.)(exec|spawn)\w*$/.test(callee);
      if ((text === 'git' || shell) && callee !== forwarder && !callee.startsWith('resolve')) {
        lines.push(file.getLineAndCharacterOfPosition(node.getStart()).line + 1);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return lines;
}

describe('git starts in production code', () => {
  it('recognises the ways to bypass the helper', () => {
    expect(
      directStarts(
        [
          "execFileP('git', args);",
          "spawn('git', ['clone']);",
          "execSync('git status');",
          'execAsync(`git ${args}`);',
          "await execGit(['status']);",
          "lines.push('git status');",
        ].join('\n'),
      ),
    ).toEqual([1, 2, 3, 4]);
  });

  it('go through execGit', () => {
    const files = execFileSync('git', ['ls-files', '--cached', '--others', '*.ts'], {
      cwd: import.meta.dirname,
      maxBuffer: 16 * 1024 * 1024,
    })
      .toString()
      .split('\n')
      .filter((f) => f && !NOT_PRODUCTION.test(f) && !f.includes('node_modules/'))
      .filter((f) => f !== 'git-exec.ts');
    const found: Record<string, number[]> = {};
    for (const f of files) {
      const lines = directStarts(
        readFileSync(path.join(import.meta.dirname, f), 'utf8'),
        FORWARDERS[f],
      );
      if (lines.length > 0) found[f] = lines;
    }
    const unexpected = Object.entries(found)
      .filter(([f, lines]) => lines.length !== DIRECT[f]?.[0])
      .map(([f, lines]) => `${f}:${lines.join(',')}`);
    expect(
      unexpected,
      'Start git with execGit (git-exec.ts). If a start needs a live stream, add it to DIRECT with the reason.',
    ).toEqual([]);
    expect(Object.keys(found).sort()).toEqual(Object.keys(DIRECT).sort());
  });
});
