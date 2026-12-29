/**
 * What a change became between two commits QA tested: did product code change,
 * or only test data, tests and documentation? The QA report counts a bug as
 * caught only for the first.
 *
 * Both sides are the branch's own diff against its base, so what a rebase
 * brought in does not count, except in a file the branch changes too.
 *
 * Decided by file name. The shared definition people read says so
 * (`QA_REPORT_DEFINITIONS` in shared/utils/qaReport.ts); keep the two alike.
 */
import type { GitRunner } from './base-drift.js';
import type { QaTestedCommit } from './qa-carry-over.js';
import { isDocFile, isTestFile } from './qa-plan-change.js';

export interface QaFixFiles {
  changed: 'product' | 'test_data' | 'none';
  productFiles: number;
  otherFiles: number;
}

/** A word of a file or folder name, so `seeds/`, `seed_quotes.py` and `qa-fixture.ts`, but not `proceed.ts`. */
const TEST_DATA_RE =
  /(^|[/._-])(seed(s|er|ers|ing)?|fixtures?|factories|test[-_]?data|sample[-_]?data|demo[-_]?data)([/._-]|$)/i;

export function isProductFile(path: string): boolean {
  return !(
    isTestFile(path) ||
    isDocFile(path) ||
    path.startsWith('.agent-hub/') ||
    TEST_DATA_RE.test(path)
  );
}

export function describeQaFix(paths: readonly string[]): QaFixFiles {
  const productFiles = paths.filter(isProductFile).length;
  return {
    changed: productFiles > 0 ? 'product' : paths.length > 0 ? 'test_data' : 'none',
    productFiles,
    otherFiles: paths.length - productFiles,
  };
}

/** The files whose content on the branch differs. Rejects when git cannot tell. */
export async function qaFilesChangedBetween(
  git: GitRunner,
  before: QaTestedCommit,
  after: QaTestedCommit,
): Promise<string[]> {
  /** Path to its mode, content and status on the branch side. */
  const own = async ({ baseSha, headSha }: QaTestedCommit) => {
    const raw = await git(['diff', '--raw', '-z', '--no-abbrev', '--no-renames', baseSha, headSha]);
    const parts = raw.split('\0');
    const files = new Map<string, string>();
    for (let i = 0; i + 1 < parts.length; i += 2) {
      // ":<old mode> <new mode> <old blob> <new blob> <status>"
      const [, mode, , blob] = parts[i]!.trim().split(' ');
      files.set(parts[i + 1]!, `${mode} ${blob}`);
    }
    return files;
  };
  const [a, b] = [await own(before), await own(after)];
  return [...new Set([...a.keys(), ...b.keys()])].filter((path) => a.get(path) !== b.get(path));
}
