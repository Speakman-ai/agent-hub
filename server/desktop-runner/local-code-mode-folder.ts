/**
 * The folder Code mode opens for a session on this local server: the
 * session's worktree when it has one, or, for a session that works in place
 * (an Open Folder project), its own project's folder. Either must be on disk.
 * The folder always comes from the session row and its project, never from
 * the page asking, so a page cannot name an arbitrary path.
 */
import { statSync } from 'node:fs';
import {
  acquireSessionWorktreeLock,
  releaseSessionWorktreeLock,
} from '../session-worktree-lock.js';

export interface LocalCodeModeSessionRow {
  /** Session rows carry no project column; the project is the one whose agent this is. */
  agent_id?: string | null;
  /** Set only by callers that already know the project; must then match it. */
  project_id?: string | null;
  worktree_path?: string | null;
  use_worktree?: number | null;
  sidebar_parent_id?: string | null;
  deleted_at?: string | null;
}

export interface LocalCodeModeProject {
  id: string;
  cwd?: string | null;
  mode?: string | null;
  workspaceKind?: string | null;
  organizationId?: string | null;
}

export type LocalCodeModeFolderResult = { ok: true; folder: string } | { ok: false; error: string };

/** How a session's project is found: by a known id, or as the project that owns its agent. */
export interface LocalCodeModeProjectLookup {
  /** Looks up a project by id. */
  getProject?: (projectId: string) => LocalCodeModeProject | null | undefined;
  /** The project whose agents include this agent. */
  getProjectForAgent?: (agentId: string) => LocalCodeModeProject | null | undefined;
}

/**
 * The session's own project. Session rows have no project column: the project
 * is the one whose agents include the session's agent. A row that names a
 * project (callers that already resolved it) is looked up by that id.
 */
export function localCodeModeProjectOf(
  session: LocalCodeModeSessionRow | null | undefined,
  lookup: LocalCodeModeProjectLookup,
): LocalCodeModeProject | null {
  if (!session) return null;
  if (session.project_id) return lookup.getProject?.(session.project_id) ?? null;
  if (session.agent_id) return lookup.getProjectForAgent?.(session.agent_id) ?? null;
  return null;
}

/** The project is the session's own: the one it names, or the one found through its agent. */
function ownProject(
  session: LocalCodeModeSessionRow,
  project: LocalCodeModeProject | null | undefined,
): project is LocalCodeModeProject {
  if (!project) return false;
  return session.project_id ? project.id === session.project_id : true;
}

function isDirectory(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Mirrors `sessionWorksInPlace` (project-mode.ts) for a local server: no
 * worktree, not a sidebar riding its parent's checkout, `use_worktree = 0`,
 * and a project that is not an internal workflow.
 */
function worksInPlace(
  session: LocalCodeModeSessionRow,
  project: LocalCodeModeProject | null | undefined,
): boolean {
  if (!project) return false;
  // getProjectMode's workflow test: these projects have no code folder to open.
  if (project.mode === 'workflow' || project.workspaceKind === 'organization') return false;
  if (project.organizationId) return false;
  if (session.sidebar_parent_id || session.worktree_path?.trim()) return false;
  return Number(session.use_worktree ?? 1) === 0;
}

export function localCodeModeFolder(
  session: LocalCodeModeSessionRow | undefined,
  deps: LocalCodeModeProjectLookup & {
    isDirectory?: (dir: string) => boolean;
  } = {},
): LocalCodeModeFolderResult {
  if (!session || session.deleted_at) {
    return { ok: false, error: 'This session is not on the local server.' };
  }
  const exists = deps.isDirectory ?? isDirectory;
  const worktree = session.worktree_path?.trim();
  if (worktree) {
    if (!exists(worktree)) {
      return { ok: false, error: 'The session worktree is not on this computer any more.' };
    }
    return { ok: true, folder: worktree };
  }
  const project = localCodeModeProjectOf(session, deps);
  if (ownProject(session, project) && worksInPlace(session, project)) {
    const folder = project.cwd?.trim();
    if (!folder) return { ok: false, error: 'This project has no folder on this computer.' };
    if (!exists(folder)) {
      return { ok: false, error: 'The project folder is not on this computer any more.' };
    }
    return { ok: true, folder };
  }
  return { ok: false, error: 'This session has no worktree on this computer.' };
}

/**
 * A session that will work in its own worktree but has none yet: worktrees are
 * made on a session's first turn, so a new session has no folder until then.
 * Sessions that work in place, sidebars on their parent's checkout, deleted
 * sessions and internal workflow projects never get one here.
 */
export function localCodeModeNeedsWorktree(
  session: LocalCodeModeSessionRow | undefined,
  project: LocalCodeModeProject | null | undefined,
): boolean {
  if (!session || session.deleted_at || !ownProject(session, project)) return false;
  if (project.mode === 'workflow' || project.workspaceKind === 'organization') return false;
  if (project.organizationId) return false;
  if (!project.cwd?.trim()) return false;
  if (session.sidebar_parent_id || session.worktree_path?.trim()) return false;
  return Number(session.use_worktree ?? 1) !== 0;
}

/** Shown when the worktree is still being made as main's lookup is about to give up. */
export const LOCAL_CODE_MODE_WORKTREE_SLOW =
  'The session worktree is still being prepared. Press Retry Code mode in a moment.';

/** Answer main a little before its own 120 second lookup timeout. */
export const LOCAL_CODE_MODE_WORKTREE_REPLY_MS = 110_000;

export interface LocalCodeModeFoldersDeps extends LocalCodeModeProjectLookup {
  getSession(sessionId: string): LocalCodeModeSessionRow | undefined;
  isDirectory?: (dir: string) => boolean;
  /**
   * Create the session's worktree the way its first turn would (same
   * ensureWorktree, same per-session lock) and store it on the session row.
   * Absent: sessions without a worktree are refused as before.
   */
  prepareWorktree?: (sessionId: string) => Promise<unknown>;
  /** Report a worktree failure for the session while it is being prepared; returns an unsubscribe. */
  watchWorktreeFailure?: (sessionId: string, onFailure: (reason: string) => void) => () => void;
  replyWithinMs?: number;
}

/**
 * The folder lookup behind Code mode's open for a local-server session. A
 * session that needs a worktree and has none gets one made on the spot, so a
 * new session opens in Code mode before its first message. Lookups for the
 * same session share one creation; one that outlasts the reply deadline keeps
 * going, and a later lookup joins it or finds the finished worktree.
 */
export function createLocalCodeModeFolders(deps: LocalCodeModeFoldersDeps) {
  const preparing = new Map<string, Promise<string | null>>();
  const replyWithinMs = deps.replyWithinMs ?? LOCAL_CODE_MODE_WORKTREE_REPLY_MS;

  function lookup(sessionId: string): LocalCodeModeFolderResult {
    return localCodeModeFolder(deps.getSession(sessionId), {
      getProject: deps.getProject,
      getProjectForAgent: deps.getProjectForAgent,
      ...(deps.isDirectory ? { isDirectory: deps.isDirectory } : {}),
    });
  }

  /** Resolves with the failure reason, or null when the worktree was made. */
  function prepare(sessionId: string, prepareWorktree: (id: string) => Promise<unknown>) {
    const running = preparing.get(sessionId);
    if (running) return running;
    let failure: string | null = null;
    const unwatch = deps.watchWorktreeFailure?.(sessionId, (reason) => {
      failure = reason;
    });
    const promise = Promise.resolve()
      .then(() => prepareWorktree(sessionId))
      .then(
        () => failure,
        (err: unknown) => (err instanceof Error ? err.message : String(err)) || 'unknown error',
      )
      .finally(() => {
        unwatch?.();
        if (preparing.get(sessionId) === promise) preparing.delete(sessionId);
      });
    preparing.set(sessionId, promise);
    return promise;
  }

  async function resolve(sessionId: string): Promise<LocalCodeModeFolderResult> {
    const first = lookup(sessionId);
    if (first.ok || !deps.prepareWorktree) return first;
    const session = deps.getSession(sessionId);
    const project = localCodeModeProjectOf(session, deps);
    if (!preparing.has(sessionId) && !localCodeModeNeedsWorktree(session, project)) return first;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<'slow'>((done) => {
      timer = setTimeout(() => done('slow'), replyWithinMs);
    });
    try {
      const outcome = await Promise.race([prepare(sessionId, deps.prepareWorktree), deadline]);
      if (outcome === 'slow') return { ok: false, error: LOCAL_CODE_MODE_WORKTREE_SLOW };
      if (outcome) {
        return { ok: false, error: `The session worktree could not be created: ${outcome}` };
      }
    } finally {
      clearTimeout(timer);
    }
    return lookup(sessionId);
  }

  return { resolve, isPreparing: (sessionId: string) => preparing.has(sessionId) };
}

/**
 * Make a local session's worktree for Code mode with the same provisioning a
 * first turn or the workspace ensure route uses, under the session's worktree
 * lock. A turn that starts meanwhile is queued and later reuses the worktree;
 * a turn already starting finishes its own ensure first and this one reuses it.
 */
export async function prepareLocalSessionWorktree(
  sessionId: string,
  deps: {
    provision(sessionId: string): Promise<string>;
    onReady?(sessionId: string, worktreePath: string): void;
    /** Start queued turns once the lock is free. */
    drainQueue?(sessionId: string): void;
  },
): Promise<string> {
  await acquireSessionWorktreeLock(sessionId, 'workspace-setup');
  try {
    const worktreePath = await deps.provision(sessionId);
    deps.onReady?.(sessionId, worktreePath);
    return worktreePath;
  } finally {
    releaseSessionWorktreeLock(sessionId, 'workspace-setup');
    // After lock waiters had their turn, like the ensure route's own drain.
    if (deps.drainQueue) setImmediate(() => deps.drainQueue?.(sessionId));
  }
}
