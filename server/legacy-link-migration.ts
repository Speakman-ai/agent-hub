/**
 * Desktop app startup step: every project linked to a Hub before linking
 * uploaded its data is moved onto the current model by `migrateLegacyLink`.
 *
 * A pass runs at startup and then on a timer, so a Hub that is down or
 * signed out, or a session still mid-turn, only delays the migration. Each
 * pass resumes the project's saved transfer, so an interrupted upgrade picks
 * up where it stopped and the Hub imports the bundle once.
 */
import { getDb } from './db.js';
import { getLinkTransfer } from './project-link-transfer.js';
import {
  isLegacyLink,
  migrateLegacyLink,
  type LegacyMigrationResult,
  type LinkDeps,
} from './remote-project-link.js';
import type { Project } from './types.js';

export const LEGACY_LINK_RETRY_MS = 2 * 60_000;

export interface LegacyLinkMigrationDeps extends LinkDeps {
  getProjects: () => Project[];
  log?: (message: string) => void;
}

/** Projects with a link from before uploads, or whose migration stopped after the Hub import. */
export function legacyLinkCandidates(projects: Project[]): Project[] {
  return projects.filter((p) => {
    if (isLegacyLink(p)) return true;
    if (!p.remoteLink?.gateway) return false;
    // A crash between saving projects.json and recording the archive.
    return getLinkTransfer(p.id, getDb())?.phase === 'imported';
  });
}

export async function runLegacyLinkMigrationPass(
  deps: LegacyLinkMigrationDeps,
): Promise<Record<string, LegacyMigrationResult>> {
  const results: Record<string, LegacyMigrationResult> = {};
  for (const project of legacyLinkCandidates(deps.getProjects())) {
    results[project.id] = await migrateLegacyLink(deps, project);
  }
  return results;
}

/** Runs a pass now and every `intervalMs` until stopped. Logs each change of outcome once. */
export function startLegacyLinkMigration(
  deps: LegacyLinkMigrationDeps,
  intervalMs = LEGACY_LINK_RETRY_MS,
): () => void {
  const log = deps.log ?? ((m: string) => console.log(m));
  const lastOutcome = new Map<string, string>();
  let running = false;
  const pass = async () => {
    if (running) return;
    running = true;
    try {
      const results = await runLegacyLinkMigrationPass(deps);
      for (const [projectId, r] of Object.entries(results)) {
        const outcome = r.status === 'migrated' ? 'migrated' : `${r.status}:${r.code}`;
        if (lastOutcome.get(projectId) === outcome) continue;
        lastOutcome.set(projectId, outcome);
        log(
          r.status === 'migrated'
            ? `[link-migration] ${projectId}: uploaded to its Hub project; the Hub now serves it.`
            : `[link-migration] ${projectId}: ${r.status} (${r.code}): ${r.message}`,
        );
      }
    } catch (err) {
      log(`[link-migration] pass failed: ${(err as Error)?.message || err}`);
    } finally {
      running = false;
    }
  };
  void pass();
  const timer = setInterval(() => void pass(), intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
