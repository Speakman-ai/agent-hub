/**
 * `GET /api/projects/:projectId/production/database`: the database of a self-running
 * project's app. The wire format, and the words web and mobile use for it.
 */

/** `none`: the app has none yet. `waiting`: it is being made. */
export const PRODUCTION_DATABASE_STATES = ['none', 'waiting', 'ready', 'failed'] as const;
export type ProductionDatabaseState = (typeof PRODUCTION_DATABASE_STATES)[number];

export const DATABASE_RESTORE_STATES = ['restoring', 'copying', 'ready', 'failed'] as const;
export type DatabaseRestoreState = (typeof DATABASE_RESTORE_STATES)[number];

/** One database of the app: the one it uses, or one a restore made. */
export interface DatabaseCopyWire {
  id: string;
  /** The app gets this one at its next start. */
  active: boolean;
  /** The app was last started with this one. */
  inUse: boolean;
  /** ISO time it was restored to. Null for the first one. */
  restoredTo: string | null;
  createdAt: string;
}

export interface DatabaseRestoreWire {
  id: string;
  state: DatabaseRestoreState;
  restoreTo: string;
  detail: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface ProductionDatabaseWire {
  state: ProductionDatabaseState;
  detail: string | null;
  sizeBytes: number | null;
  limitBytes: number | null;
  measuredAt: string | null;
  /** Restores are possible to any second from `from` to `to`. */
  backup: { from: string; to: string; retentionDays: number } | null;
  /** The last time a backup was restored and read, to prove that it can be. */
  drill: { ok: boolean; detail: string; at: string } | null;
  databases: DatabaseCopyWire[];
  restores: DatabaseRestoreWire[];
  password: {
    changedAt: string;
    /** `changing`: asked for. `old_still_works`: until no copy of the app uses it. */
    state: 'settled' | 'changing' | 'old_still_works';
  } | null;
  /** Whether this caller may restore, switch, delete and change the password. */
  canManage: boolean;
}

export const PRODUCTION_DATABASE_COPY = {
  title: 'Database',
  hint: 'The PostgreSQL database of the production app. The app gets its address as DATABASE_URL; pull request and QA environments never do.',
  readOnly: 'Only an Admin or Owner can change the database.',
  loadFailed: 'The database could not be loaded.',
  size: 'Size',
  backup: 'Last backup',
  drill: 'Last restore test',
  password: 'Password',
  noBackup: 'None yet',
  noDrill: 'None yet. One runs every week.',
  notMeasured: 'Not measured yet',
  restoreTitle: 'Restore',
  restoreHint:
    'Makes a new database with the data as it was at that time. The app keeps using the current one until you switch it. This usually takes 30 minutes or more.',
  restoreLabel: 'Restore to (UTC, YYYY-MM-DD HH:MM:SS)',
  restoreButton: 'Restore to a new database',
  restoreConfirm: 'Restore into a new database? The current one is not changed.',
  databasesTitle: 'Databases',
  use: 'Use this one',
  useConfirm:
    'Switch the app to this database? It takes effect when the app is next started. What was written since is not in this database; the current one is kept.',
  remove: 'Delete',
  removeConfirm: 'Delete this database and the data in it? This cannot be undone.',
  changePassword: 'Change password',
  changePasswordConfirm:
    'Change the password? The app gets the new one when it is next started, and the old one works until then.',
  passwordChanging: 'Being changed.',
  passwordOldWorks: 'Changed. The old one works until no running copy of the app uses it.',
} as const;

export const PRODUCTION_DATABASE_STATE_LABELS: Record<ProductionDatabaseState, string> = {
  none: 'None',
  waiting: 'Being created',
  ready: 'Ready',
  failed: 'Failed',
};

const RESTORE_LABELS: Record<DatabaseRestoreState, string> = {
  restoring: 'Restoring the backup',
  copying: 'Copying the data',
  ready: 'Done',
  failed: 'Failed',
};

export function databaseBytes(bytes: number): string {
  const units = ['B', 'KiB', 'MiB', 'GiB'];
  let n = bytes;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${i === 0 || n >= 100 ? Math.round(n) : Number(n.toFixed(1))} ${units[i]}`;
}

/** `2026-12-30 14:05:09 UTC` */
export const databaseTime = (iso: string): string => `${iso.slice(0, 10)} ${iso.slice(11, 19)} UTC`;

export function databaseSizeText(db: ProductionDatabaseWire): string {
  if (db.sizeBytes === null || db.limitBytes === null) {
    return PRODUCTION_DATABASE_COPY.notMeasured;
  }
  const percent = Math.round((db.sizeBytes / db.limitBytes) * 100);
  return `${databaseBytes(db.sizeBytes)} of ${databaseBytes(db.limitBytes)} (${percent}%)`;
}

export function databaseBackupText(db: ProductionDatabaseWire): string {
  if (!db.backup) return PRODUCTION_DATABASE_COPY.noBackup;
  return `${databaseTime(db.backup.to)}. Can be restored to any second since ${databaseTime(db.backup.from)}; kept for ${db.backup.retentionDays} days.`;
}

export function databaseDrillText(db: ProductionDatabaseWire): string {
  if (!db.drill) return PRODUCTION_DATABASE_COPY.noDrill;
  return `${db.drill.ok ? 'Passed' : 'Failed'} ${databaseTime(db.drill.at)}. ${db.drill.detail}`;
}

export function databasePasswordText(db: ProductionDatabaseWire): string | null {
  if (!db.password) return null;
  if (db.password.state === 'changing') return PRODUCTION_DATABASE_COPY.passwordChanging;
  if (db.password.state === 'old_still_works') return PRODUCTION_DATABASE_COPY.passwordOldWorks;
  return `Set ${databaseTime(db.password.changedAt)}`;
}

export function databaseCopyText(copy: DatabaseCopyWire): string {
  const what = copy.restoredTo
    ? `Restored to ${databaseTime(copy.restoredTo)}`
    : `Created ${databaseTime(copy.createdAt)}`;
  if (copy.active)
    return `${what}. ${copy.inUse ? 'Used by the app.' : 'Used from the next start on.'}`;
  return copy.inUse ? `${what}. Used until the app is started again.` : what;
}

export function databaseRestoreText(restore: DatabaseRestoreWire): string {
  const text = `${databaseTime(restore.restoreTo)}: ${RESTORE_LABELS[restore.state]}`;
  return restore.detail ? `${text}. ${restore.detail}` : text;
}

export const restoreUnderWay = (db: ProductionDatabaseWire): boolean =>
  db.restores.some((r) => r.state === 'restoring' || r.state === 'copying');

/** What was typed, read as UTC. Null when it is not a time. */
export function parseRestoreTime(text: string): string | null {
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::(\d{2}))?$/.exec(text.trim());
  if (!m) return null;
  const at = new Date(`${m[1]}T${m[2]}:${m[3] ?? '00'}.000Z`);
  // The Date constructor rolls February 30 over instead of refusing it.
  return !Number.isNaN(at.getTime()) && at.toISOString().startsWith(m[1]!)
    ? at.toISOString()
    : null;
}

/** What the restore field starts with: the newest time a restore can go to. */
export const restoreTimeText = (iso: string): string => `${iso.slice(0, 10)} ${iso.slice(11, 19)}`;

export interface DatabaseField {
  key: 'status' | 'size' | 'backup' | 'drill' | 'password';
  label: string;
  text: string;
  bad: boolean;
}

/** The lines both clients show, in order. */
export function databaseFields(db: ProductionDatabaseWire): DatabaseField[] {
  const status = PRODUCTION_DATABASE_STATE_LABELS[db.state];
  const fields: DatabaseField[] = [
    {
      key: 'status',
      label: 'Status',
      text: db.detail ? `${status}. ${db.detail}` : status,
      bad: db.state === 'failed',
    },
  ];
  if (db.state !== 'ready') return fields;
  const copy = PRODUCTION_DATABASE_COPY;
  fields.push(
    {
      key: 'size',
      label: copy.size,
      text: databaseSizeText(db),
      bad: db.sizeBytes !== null && db.limitBytes !== null && db.sizeBytes >= 0.8 * db.limitBytes,
    },
    { key: 'backup', label: copy.backup, text: databaseBackupText(db), bad: false },
    {
      key: 'drill',
      label: copy.drill,
      text: databaseDrillText(db),
      bad: db.drill?.ok === false,
    },
    { key: 'password', label: copy.password, text: databasePasswordText(db) ?? '', bad: false },
  );
  return fields;
}
