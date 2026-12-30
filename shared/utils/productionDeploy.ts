/**
 * Deploys of the production app of a self-running project: what the server adds to such
 * a deployment, and the words web and mobile show for it.
 */
import {
  deployHealthBadge,
  type DeployHealthTone,
  type DeploymentHealthWire,
} from './deployHealth.js';

/**
 * Agent Hub cannot check this. The version before goes on serving while a migration runs,
 * and may get the visitors back after it.
 */
export const MIGRATION_RULE =
  'A migration must keep the version before it working. Add columns and tables first, and remove or rename what the old code still uses in a later deploy, once the new version is verified.';

/**
 * `none`: there was none to run. `unknown`: it began, and nobody can say how it ended.
 */
export type ProductionMigrationState = 'none' | 'done' | 'failed' | 'unknown';

/**
 * `deploy`: a commit was put live. `switch_back`: visitors got the version before back.
 * `started`: a person had started the app before there was a deploy of it.
 */
export type ProductionReleaseKind = 'deploy' | 'switch_back' | 'started';

export interface ProductionReleaseWire {
  kind: ProductionReleaseKind;
  /** What was live before. Null for the first one. */
  fromRef: string | null;
  /** Commits since `fromRef`. Null when they could not be counted. */
  commits: number | null;
  /** On a switch back: how the migration of the version that failed went. */
  migration: ProductionMigrationState;
}

export interface ProductionDeploymentLike {
  ref?: string | null;
  status?: string | null;
  started_at?: string | null;
  completed_at?: string | null;
  health?: DeploymentHealthWire | null;
  release?: ProductionReleaseWire | null;
}

export const PRODUCTION_DEPLOYS_TITLE = 'Deploys';
export const PRODUCTION_DEPLOYS_SHOWN = 10;
export const DEPLOY_LATEST_LABEL = 'Deploy latest commit';

const short = (ref: string): string => (/^[0-9a-f]{40}$/i.test(ref) ? ref.slice(0, 7) : ref);

/** "1a2b3c4 to 5d6e7f8, 3 commits". */
export function productionDeployRange(deployment: ProductionDeploymentLike): string {
  const to = short(deployment.ref ?? '');
  const release = deployment.release;
  if (!release?.fromRef) return to;
  const { commits } = release;
  const count = commits === null ? '' : `, ${commits} ${commits === 1 ? 'commit' : 'commits'}`;
  return `${short(release.fromRef)} to ${to}${count}`;
}

const at = (value: string | null | undefined): number | null => {
  if (!value) return null;
  const ms = Date.parse(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`);
  return Number.isNaN(ms) ? null : ms;
};

/** "4 min 10 s". Null while it has not ended. */
export function productionDeployDuration(deployment: ProductionDeploymentLike): string | null {
  const from = at(deployment.started_at);
  const to = at(deployment.completed_at);
  if (from === null || to === null || to < from) return null;
  const seconds = Math.round((to - from) / 1000);
  const minutes = Math.floor(seconds / 60);
  return minutes ? `${minutes} min ${seconds % 60} s` : `${seconds} s`;
}

const STATUS: Record<string, { label: string; tone: DeployHealthTone }> = {
  pending: { label: 'starting', tone: 'busy' },
  awaiting_approval: { label: 'waits for approval', tone: 'busy' },
  running: { label: 'deploying', tone: 'busy' },
  success: { label: 'live', tone: 'ok' },
  error: { label: 'failed', tone: 'bad' },
  cancelled: { label: 'cancelled', tone: 'off' },
};

/** How it went: its health check once visitors were on it, its status before that. */
export function productionDeployOutcome(deployment: ProductionDeploymentLike): {
  label: string;
  tone: DeployHealthTone;
} {
  return (
    deployHealthBadge(deployment) ??
    STATUS[deployment.status ?? ''] ?? { label: String(deployment.status), tone: 'off' }
  );
}

/** What a person should know about the database after it, in full sentences. */
export function productionDeployNotes(deployment: ProductionDeploymentLike): string[] {
  const { release, status } = deployment;
  if (!release) return [];
  if (release.kind === 'switch_back') {
    const note = switchedBackSchemaNote(release.migration);
    return note ? [note] : [];
  }
  if (release.kind === 'started') return ['Started by a person, before this deploy history.'];
  switch (release.migration) {
    case 'done':
      return status === 'success'
        ? [`Its migration ran. ${MIGRATION_RULE}`]
        : [
            'Its migration ran before the deploy ended, so the version before it now runs on the new database schema.',
          ];
    case 'failed':
      return [MIGRATION_NOT_UNDONE];
    case 'unknown':
      return [
        `Nobody can say whether its migration finished. ${MIGRATION_NOT_UNDONE} Check the database before the next deploy.`,
      ];
    default:
      return [];
  }
}

export const MIGRATION_NOT_UNDONE =
  'Agent Hub does not undo what a migration changed before it stopped.';

/** On a switch back: the old code may be on the new schema. Null when no migration ran. */
export function switchedBackSchemaNote(migration: ProductionMigrationState): string | null {
  return migration === 'none'
    ? null
    : 'The migration of the version that failed had run, and it is not undone: the old version now runs on the new database schema.';
}
