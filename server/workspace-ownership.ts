/**
 * Which Hub made a folder under the workspaces root.
 *
 * Several Hubs can use one root (the desktop app beside a developer's Hub, or a
 * Hub on a copied database), and each sees the others' folders as leftovers. So
 * the Hub that makes a clone or checkout writes its identity
 * (`hub-instance-id.ts`) to `<root>/.owners/<path>` first, and a Hub deletes only
 * folders with its own identity. The first one to write it keeps the folder.
 *
 * A folder from before this record existed is judged by the Hub's own database,
 * which knows the sessions and runs it made. Anything else is of unknown origin
 * and stays.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import path from 'path';
import { WORKSPACES_ROOT } from './workspaces-root.js';

export interface WorkspaceOwnershipDeps {
  hubId: () => string;
  /** This Hub made the session. Takes the first 8 characters of its id. False when it cannot tell. */
  ownsSession: (sessionId: string) => boolean;
  /** This Hub made the Finalize run or deployment. False when it cannot tell. */
  ownsRun?: (runId: string) => boolean;
}

export type WorkspaceOwner = 'own' | 'other' | 'unknown';

let deps: WorkspaceOwnershipDeps | null = null;

/** Until this is called nothing is owned, so nothing is deleted. */
export function configureWorkspaceOwnership(next: WorkspaceOwnershipDeps | null): void {
  deps = next;
}

const SESSION_DIR = /^session-([^/]{8})$/;
const RUN_DIR = /^\.finalize-source\/([^/]+?)(?:\.job\.[^/]*)?$/;

function ownerFile(folder: string, root: string): string | null {
  const rel = path.relative(root, path.resolve(folder));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return path.join(root, '.owners', rel);
}

function myId(): string | null {
  try {
    return deps?.hubId() ?? null;
  } catch {
    return null;
  }
}

export function workspaceOwner(folder: string, root: string = WORKSPACES_ROOT): WorkspaceOwner {
  const file = ownerFile(folder, root);
  const me = myId();
  if (!file || !deps || !me) return 'unknown';
  let recorded: string | null = null;
  try {
    recorded = readFileSync(file, 'utf8').trim();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return 'unknown';
  }
  if (recorded) return recorded === me ? 'own' : 'other';
  if (recorded !== null) return 'unknown';
  const rel = path.relative(root, path.resolve(folder)).split(path.sep).join('/');
  const session = SESSION_DIR.exec(path.posix.basename(rel));
  const run = RUN_DIR.exec(rel);
  try {
    if (session) return deps.ownsSession(session[1]!) ? 'own' : 'unknown';
    if (run) return deps.ownsRun?.(run[1]!) ? 'own' : 'unknown';
  } catch {
    // Cannot tell.
  }
  return 'unknown';
}

/** A record without a folder is another Hub about to make it, unless it is older than this. */
const ABANDONED_CLAIM_MS = 60 * 60_000;

/**
 * Record this Hub as the maker of a folder nobody has recorded yet, and say whose
 * it is afterwards. Call it before creating the folder. One that is already there
 * is only recorded when the database says this Hub made it. `unknown` means nothing
 * was recorded: an existing folder is then not this Hub's to use or delete.
 */
export function claimWorkspace(folder: string, root: string = WORKSPACES_ROOT): WorkspaceOwner {
  const file = ownerFile(folder, root);
  const me = myId();
  if (!file || !me) return 'unknown';
  try {
    if (existsSync(folder)) {
      const owner = workspaceOwner(folder, root);
      if (owner !== 'own') return owner;
    }
    mkdirSync(path.dirname(file), { recursive: true });
    if (!existsSync(folder) && existsSync(file)) {
      const age = Date.now() - statSync(file).mtimeMs;
      if (age > ABANDONED_CLAIM_MS) rmSync(file, { force: true });
    }
    writeFileSync(file, `${me}\n`, { flag: 'wx' });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
      console.warn(`[Workspace] could not record the owner of ${folder}:`, (err as Error).message);
    }
  }
  return workspaceOwner(folder, root);
}

/** Drop the record once the folder is gone. */
export function forgetWorkspace(folder: string, root: string = WORKSPACES_ROOT): void {
  const file = ownerFile(folder, root);
  if (file && !existsSync(folder) && workspaceOwner(folder, root) !== 'other') {
    rmSync(file, { force: true });
  }
}
