/**
 * Which merged cards a production signal points at, and how sure that is. Pure.
 *
 * Confidence is coarse on purpose, so that the stats can count "high or better":
 *   certain  the defect names the change: its pull request was reverted, or a
 *            person chose the card
 *   high     a rolled back release of up to 3 cards; a signal whose release had
 *            up to 3 cards that touch the same file or feature, or only one card
 *   medium   a rolled back release of up to 10 cards; more than 3 such cards in
 *            the release; a release of up to 3 cards and no other hint; the same
 *            file or feature in up to 2 merged cards, without a known release
 *   low      everything wider
 * How recent a change is never makes it a suspect by itself.
 */
import {
  featureForSignal,
  featuresForPath,
  type FeatureEntry,
  type FeatureMap,
} from '../feature-map.js';
import type {
  EscapedDefectConfidence,
  EscapedDefectMatch,
} from '../../shared/utils/escapedDefects.js';
import type { ChangeWithFiles } from './escaped-defect-changes.js';

export interface DefectHints {
  route?: string | null;
  /** A file of the repository, or its path on the machine it ran on. */
  path?: string | null;
  feature?: string | null;
}

export interface DefectMatch {
  change: ChangeWithFiles;
  matchedBy: EscapedDefectMatch;
  confidence: EscapedDefectConfidence;
}

/** Whether `path` is that file of the repository. It may start with the folder the app runs in. */
const isFile = (path: string, file: string): boolean =>
  path === file || (file.includes('/') && path.endsWith(`/${file}`));

/** The features the hints point at. Several only when a file belongs to several. */
export function featuresOfHints(
  map: FeatureMap | null,
  hints: DefectHints,
  files: readonly string[] = [],
): FeatureEntry[] {
  if (!map) return [];
  const path = hints.path ? (files.find((f) => isFile(hints.path!, f)) ?? hints.path) : null;
  const one = featureForSignal(map, { ...hints, path });
  if (one) return [one];
  return path ? featuresForPath(map, path) : [];
}

/** Confidence by how many cards fit: up to `high` of them, up to `medium`, or more. */
export function confidenceFor(
  count: number,
  limits: { high: number; medium: number },
): EscapedDefectConfidence {
  if (count <= limits.high) return 'high';
  return count <= limits.medium ? 'medium' : 'low';
}

export const ROLLBACK_LIMITS = { high: 3, medium: 10 };
const RELEASE_FIT_LIMITS = { high: 3, medium: Infinity };
const RELEASE_LIMITS = { high: 1, medium: 3 };
const PATH_LIMITS = { high: 0, medium: 2 };

const cardCount = (changes: readonly ChangeWithFiles[]): number =>
  new Set(changes.map((c) => c.cardId)).size;

/** The changes that touch the named file, else those that touch its feature. */
function fitting(
  changes: readonly ChangeWithFiles[],
  map: FeatureMap | null,
  hints: DefectHints,
): { by: 'path' | 'feature'; changes: ChangeWithFiles[] } | null {
  const { path } = hints;
  if (path) {
    const same = changes.filter((c) => c.files?.some((f) => isFile(path, f)));
    if (same.length > 0) return { by: 'path', changes: same };
  }
  const allFiles = changes.flatMap((c) => c.files ?? []);
  const wanted = new Set(featuresOfHints(map, hints, allFiles).map((f) => f.id));
  if (!map || wanted.size === 0) return null;
  const same = changes.filter((c) =>
    c.files?.some((file) => featuresForPath(map, file).some((f) => wanted.has(f.id))),
  );
  return same.length > 0 ? { by: 'feature', changes: same } : null;
}

export function matchSignal(args: {
  /** Merged in the 14 days before the defect was first seen. */
  changes: readonly ChangeWithFiles[];
  featureMap: FeatureMap | null;
  hints: DefectHints;
  /** The cards of the release that had the problem. Null when no deployment is known for it. */
  releaseCards: ReadonlySet<string> | null;
}): DefectMatch[] {
  const { changes, featureMap, hints, releaseCards } = args;
  const matches = (
    list: readonly ChangeWithFiles[],
    matchedBy: EscapedDefectMatch,
    confidence: EscapedDefectConfidence,
  ): DefectMatch[] => list.map((change) => ({ change, matchedBy, confidence }));

  const shipped = releaseCards ? changes.filter((c) => releaseCards.has(c.cardId)) : [];
  const inRelease = fitting(shipped, featureMap, hints);
  if (inRelease) {
    return matches(
      inRelease.changes,
      inRelease.by === 'path' ? 'release_path' : 'release_feature',
      confidenceFor(cardCount(inRelease.changes), RELEASE_FIT_LIMITS),
    );
  }
  const anywhere = fitting(changes, featureMap, hints);
  if (anywhere) {
    return matches(
      anywhere.changes,
      anywhere.by,
      confidenceFor(cardCount(anywhere.changes), PATH_LIMITS),
    );
  }
  // The evidence points at something no card is known to have touched.
  const contradicted = Boolean(hints.path || hints.route || hints.feature);
  return matches(
    shipped,
    'release',
    contradicted ? 'low' : confidenceFor(releaseCards?.size ?? 0, RELEASE_LIMITS),
  );
}
