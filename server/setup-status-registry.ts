/**
 * The rows of a self-running project's setup status. Each is registered by the
 * module that owns the thing, with a function that says how it stands;
 * `project-setup-status.ts` runs them, and the route, both clients and the launch
 * run take whatever is registered.
 *
 * To add a row, call {@link registerSetupItem} at the top level of a module and
 * import that module in `project-setup-status.ts`. An id that is taken throws.
 *
 * A check reads what the Hub already stores. It starts nothing and calls no
 * outside service. What the states mean is in `shared/utils/setupStatus.ts`;
 * `failing` needs stored evidence of a real check that failed.
 */
import type { DbHandle } from './db.js';
import type { QaSetupCommit } from './finalize/qa-setup.js';
import type { Project } from './types.js';
import type { SetupKind, SetupRecord } from '../shared/utils/setupRecord.js';
import type { SetupItemState } from '../shared/utils/setupStatus.js';

export interface SetupCheckContext {
  project: Project;
  /** The org the project is in. Another one can be active after an await. */
  org: DbHandle;
  /** The latest unattended setup run of a kind. It never decides that a row is ready. */
  record: (kind: SetupKind) => SetupRecord | null;
  /** The tip of the default branch, or null when there is no readable repository. */
  defaultBranch: () => Promise<QaSetupCommit | null>;
  /** A file as it is on the default branch, or null when it is not there. */
  readDefaultBranchFile: (file: string) => Promise<string | null>;
}

export interface SetupCheckResult {
  state: SetupItemState;
  /** One sentence or two, for people. */
  reason: string;
  /** Whether a setup session helps. By default only while something is missing. */
  setupHelps?: boolean;
}

export interface SetupItem {
  /** snake_case and stable: the launch run asks for rows by it. */
  id: string;
  label: string;
  /** Rows are shown from low to high. */
  order: number;
  check: (ctx: SetupCheckContext) => SetupCheckResult | Promise<SetupCheckResult>;
  /**
   * The route that starts its setup session, after `/api/projects/:projectId/`.
   * It must need the Admin role and answer with `{ session }`.
   */
  setupPath?: string;
  /** Only a person can put it right, so the product owner plans nothing for it. */
  onlyPerson?: true;
  /**
   * Whether the Hub has looked and it is not there, so that the product owner has to plan
   * it like a row that fails. Left out, a missing row is only told to it.
   */
  epicHasToBring?: (project: Project, org: DbHandle) => boolean;
  /** Set when that setup can also run unattended; its record is shown on the row. */
  kind?: SetupKind;
}

const items = new Map<string, SetupItem>();

/** Returns a function that removes the row again. */
export function registerSetupItem(item: SetupItem): () => void {
  if (!/^[a-z][a-z0-9_]*$/.test(item.id)) {
    throw new Error(`setup item id "${item.id}" is not snake_case`);
  }
  if (items.has(item.id)) throw new Error(`setup item "${item.id}" is registered already`);
  items.set(item.id, item);
  return () => {
    if (items.get(item.id) === item) items.delete(item.id);
  };
}

export function setupItems(): SetupItem[] {
  return [...items.values()].sort((a, b) => a.order - b.order);
}

export const onlyPersonCanFix = (id: string): boolean => items.get(id)?.onlyPerson ?? false;

export const epicHasToBring = (id: string, project: Project, org: DbHandle): boolean =>
  items.get(id)?.epicHasToBring?.(project, org) ?? false;
