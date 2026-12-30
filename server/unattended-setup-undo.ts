/**
 * Project settings an unattended setup writes while it runs: the dev server
 * config has to be saved before a preview can prove it, and test accounts before
 * a readiness check can sign in with them. Each write is recorded with what it
 * replaced, and a run that stops puts that back. A setting somebody else has
 * changed since keeps their value.
 */
import {
  listRawPreviewSecretRows,
  replacePreviewSecretsMixed,
  type PreviewSecretRawRow,
} from './preview/preview-secrets-store.js';
import { rawFinalizeQaAccounts, restoreRawFinalizeQaAccounts } from './qa-environments.js';
import type { Project } from './types.js';

/** `after` is what the run wrote last, to tell its value from somebody else's. */
interface Change<T> {
  before: T | null;
  after: T | null;
}

export interface SetupUndo {
  /** `project.prEnv` as JSON. */
  prEnv?: Change<string>;
  /** Stored project secrets by name, encrypted. `after` is the ciphertext. */
  secrets?: Record<string, { before: PreviewSecretRawRow | null; after: string | null }>;
  /** The Finalize QA accounts as stored. */
  qaAccounts?: Change<string>;
}

interface Snapshot {
  prEnv: string | null;
  secrets: Map<string, PreviewSecretRawRow>;
  qaAccounts: string | null;
}

export function snapshotSetupSettings(project: Project): Snapshot {
  return {
    prEnv: project.prEnv ? JSON.stringify(project.prEnv) : null,
    secrets: new Map(listRawPreviewSecretRows(project.id).map((row) => [row.key, row])),
    qaAccounts: rawFinalizeQaAccounts(project.id),
  };
}

/** Add what changed between two snapshots. The first `before` of a setting stays. */
export function withSetupChanges(undo: SetupUndo, before: Snapshot, after: Snapshot): SetupUndo {
  const next: SetupUndo = { ...undo };
  for (const key of ['prEnv', 'qaAccounts'] as const) {
    if (before[key] !== after[key]) {
      next[key] = { before: (undo[key] ?? { before: before[key] }).before, after: after[key] };
    }
  }
  for (const name of new Set([...before.secrets.keys(), ...after.secrets.keys()])) {
    const old = before.secrets.get(name) ?? null;
    const now = after.secrets.get(name)?.value_ciphertext ?? null;
    if ((old?.value_ciphertext ?? null) === now) continue;
    const first = undo.secrets?.[name];
    next.secrets = {
      ...next.secrets,
      [name]: { before: first ? first.before : old, after: now },
    };
  }
  return next;
}

/** Put the settings back. Returns the names of those left alone because they changed since. */
export function undoSetupChanges(
  project: Project,
  undo: SetupUndo,
  saveProjects: () => void,
): string[] {
  const now = snapshotSetupSettings(project);
  const kept: string[] = [];

  if (undo.prEnv) {
    if (now.prEnv === undo.prEnv.after) {
      const target = project as { prEnv?: unknown };
      if (undo.prEnv.before === null) delete target.prEnv;
      else target.prEnv = JSON.parse(undo.prEnv.before);
      saveProjects();
    } else kept.push('dev server');
  }

  const mine = Object.entries(undo.secrets ?? {}).filter(([name, { after }]) => {
    const same = (now.secrets.get(name)?.value_ciphertext ?? null) === after;
    if (!same) kept.push(`secret ${name}`);
    return same;
  });
  if (mine.length > 0) {
    const names = new Set(mine.map(([name]) => name));
    const others = [...now.secrets.values()].filter((row) => !names.has(row.key));
    // A stored name keeps its value when passed through, so drop it first.
    replacePreviewSecretsMixed(project.id, [], others);
    const old = mine.flatMap(([, { before }]) => before ?? []);
    if (old.length > 0) replacePreviewSecretsMixed(project.id, [], [...others, ...old]);
  }

  if (undo.qaAccounts) {
    if (now.qaAccounts === undo.qaAccounts.after) {
      restoreRawFinalizeQaAccounts(project.id, undo.qaAccounts.before);
    } else kept.push('test accounts');
  }
  return kept;
}
