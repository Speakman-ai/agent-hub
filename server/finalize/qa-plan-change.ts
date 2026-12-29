/**
 * The unmerged change Finalize QA tests: which files it touches, a bounded
 * patch, the features it belongs to, and whether it is obviously nothing a
 * browser could observe.
 */
import { createHash } from 'crypto';
import {
  FEATURE_MAP_RELATIVE_PATH,
  featuresForPath,
  parseFeatureMap,
  type FeatureEntry,
} from '../feature-map.js';
import {
  DIFF_SPAWN_MAX_BUFFER,
  defaultRunGit,
  orderUnifiedDiffForReviewCorpus,
  truncateDiffAtFileBoundary,
} from './reviewer-dispatch.js';

/** The seed is one argv string on some engines, so every part of it is bounded. */
export const QA_DIFF_BYTE_LIMIT = 48_000;

export type RunGit = typeof defaultRunGit;

export interface QaChangedFile {
  path: string;
  /** Git status letter: A, M, D or T. A rename is a D and an A. */
  status: string;
}

export interface QaChange {
  baseSha: string;
  headSha: string;
  files: QaChangedFile[];
  /** Patch text, or '' when git could not produce one. */
  diff: string;
  /** What is missing from `diff`, or null when it is complete. */
  diffCut: string | null;
  /** Features whose paths the change touches, most touched first. */
  features: FeatureEntry[];
  /** Equal for two commits exactly when the branch's own diff is the same. */
  fingerprint: string;
}

/** Parse `git diff --raw -z --no-renames`. */
export function parseRawDiff(raw: string): QaChangedFile[] {
  const parts = raw.split('\0');
  const files: QaChangedFile[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const status = parts[i]!.trim().split(' ').at(-1);
    if (status) files.push({ status: status[0]!, path: parts[i + 1]! });
  }
  return files;
}

function describeCut(cut: ReturnType<typeof truncateDiffAtFileBoundary>): string | null {
  const parts: string[] = [];
  if (cut.severedPatch) parts.push('the patch shown stops partway through its file');
  if (cut.omittedFileCount > 0) {
    parts.push(`the patches of ${cut.omittedFileCount} changed file(s) are not shown`);
  }
  return parts.length > 0 ? parts.join(', and ') : null;
}

/** Features touched by the change. An absent or invalid map matches nothing. */
function matchFeatures(mapText: string, files: readonly QaChangedFile[]): FeatureEntry[] {
  const parsed = parseFeatureMap(mapText);
  if (!parsed.ok) return [];
  const hits = new Map<FeatureEntry, number>();
  for (const f of files) {
    for (const feature of featuresForPath(parsed.map, f.path)) {
      hits.set(feature, (hits.get(feature) ?? 0) + 1);
    }
  }
  return [...hits].sort((a, b) => b[1] - a[1]).map(([feature]) => feature);
}

/**
 * Read base...HEAD from the worktree Finalize validates. Only committed content
 * is read. Rejects when the commits or the file list cannot be read; a patch
 * that cannot be read is reported in `diffCut`.
 */
export async function readQaChange(args: {
  sourcePath: string;
  baseSha: string;
  headSha: string;
  runGit?: RunGit;
}): Promise<QaChange> {
  const { headSha } = args;
  const runGit = args.runGit ?? defaultRunGit;
  const git = async (...argv: string[]) =>
    (
      await runGit(argv, {
        cwd: args.sourcePath,
        timeoutMs: 60_000,
        maxBufferBytes: DIFF_SPAWN_MAX_BUFFER,
      })
    ).stdout;

  const baseSha = (await git('merge-base', args.baseSha, headSha)).trim();
  const raw = await git('diff', '--raw', '-z', '--no-abbrev', '--no-renames', baseSha, headSha);
  const files = parseRawDiff(raw);

  let diff = '';
  let diffCut: string | null = null;
  try {
    const patch = await git('diff', '--no-color', '--no-ext-diff', baseSha, headSha);
    const cut = truncateDiffAtFileBoundary(
      orderUnifiedDiffForReviewCorpus(patch),
      QA_DIFF_BYTE_LIMIT,
    );
    diff = cut.diff;
    diffCut = describeCut(cut);
  } catch {
    diffCut = 'the patch could not be read, so only the file list is available';
  }

  let mapText = '';
  try {
    mapText = await git('show', `${headSha}:${FEATURE_MAP_RELATIVE_PATH}`);
  } catch {
    /* no feature map at this commit */
  }
  return {
    baseSha,
    headSha,
    files,
    diff,
    diffCut,
    features: mapText ? matchFeatures(mapText, files) : [],
    fingerprint: createHash('sha256').update(raw).digest('hex'),
  };
}

const TEST_FILE_RE =
  /(^|\/)(__tests__|__snapshots__)\/|\.(test|spec)\.[cm]?[jt]sx?(\.snap)?$|(^|\/)test_[^/]+\.py$|_test\.(py|go)$|_spec\.rb$/;
/** Markdown elsewhere may be content the app renders, so only these count as docs. */
const DOC_FILE_RE =
  /^docs\/.*\.md$|^[^/]+\.md$|(^|\/)(README|CHANGELOG|CONTRIBUTING|AGENTS|CLAUDE)\.md$|^LICENSE(\.txt)?$/;

export const isTestFile = (path: string) => TEST_FILE_RE.test(path);
export const isDocFile = (path: string) => DOC_FILE_RE.test(path);

/**
 * Why the change has nothing to test without asking an agent, or null when an
 * agent has to decide. Errs towards null: one other file, or a document a
 * feature owns, is enough.
 */
export function nothingToTestByRule(change: Pick<QaChange, 'files' | 'features'>): string | null {
  const { files } = change;
  if (files.length === 0) return 'The branch has no changes against its base.';
  const isTest = (f: QaChangedFile) => isTestFile(f.path);
  const isDoc = (f: QaChangedFile) => isDocFile(f.path);
  if (!files.every((f) => isTest(f) || isDoc(f))) return null;
  const docs = files.filter((f) => !isTest(f));
  if (docs.length > 0 && change.features.length > 0) return null;
  if (docs.length === 0) return 'Only automated tests changed.';
  return docs.length === files.length
    ? 'Only documentation changed.'
    : 'Only documentation and automated tests changed.';
}
