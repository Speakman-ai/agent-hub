/** Rows of `production-domains-schema.ts`. No decisions here. */
import { createHash, randomUUID } from 'crypto';
import { getOrgsDb } from '../orgs.js';
import type {
  DomainRecordType,
  ProductionDomainState,
} from '../../shared/utils/productionDomain.js';
import { APP_PORT_RANGE } from './production-app-ports.js';

export interface ProjectKey {
  orgId: string;
  projectId: string;
}

export interface DomainName {
  hostname: string;
  /** Redirects to the domain's own hostname instead of serving the app. */
  redirects: boolean;
  claimed: boolean;
  /** Its DNS pointed at the edge at the last check. */
  ok: boolean;
  /** What is wrong with its DNS. */
  detail: string | null;
}

export interface DomainRecord {
  type: DomainRecordType;
  /** The whole name, e.g. `mail._domainkey.example.com`. */
  name: string;
  value: string;
  /** What it is for, in a few words for people. */
  purpose: string;
}

export interface StoredDomainRecord extends DomainRecord {
  source: string;
  ok: boolean;
  detail: string | null;
}

export interface ProductionDomain extends ProjectKey {
  id: string;
  hostname: string;
  state: ProductionDomainState;
  /** What is missing or wrong, in a sentence. */
  detail: string | null;
  /** When its checks began. */
  since: number;
  checkedAt: number | null;
  nextCheckAt: number;
  wrongSince: number | null;
  liveSince: number | null;
  names: DomainName[];
}

export interface DomainRequest extends ProjectKey {
  id: string;
  action: 'set' | 'remove';
  hostname: string;
  askedBy: string;
  state: 'waiting' | 'done' | 'denied' | 'failed';
  detail: string | null;
  createdAt: number;
  endedAt: number | null;
}

type Row = Record<string, any>;

// The built-in address

const LABEL = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;
/** Names people take for the operator's own, or that mail and DNS software looks for. */
const RESERVED = new Set([
  ...['www', 'api', 'app', 'apps', 'admin', 'hub', 'edge', 'status', 'preview', 'login', 'auth'],
  ...['account', 'accounts', 'billing', 'support', 'help', 'security', 'abuse', 'postmaster'],
  ...[
    'mail',
    'bounces',
    'email',
    'smtp',
    'imap',
    'pop',
    'mx',
    'ns',
    'ns1',
    'ns2',
    'dns',
    'ftp',
    'cdn',
  ],
  ...['static', 'assets', 'localhost', 'wpad', 'autoconfig', 'autodiscover', 'isatap'],
]);

/**
 * The DNS label for a project id. An id that is one already is used as it is; any
 * other gets a short hash, so two that look alike once cleaned stay apart.
 */
export function addressLabel({ orgId, projectId }: ProjectKey, taken: boolean): string {
  const usable =
    projectId.length <= 63 &&
    LABEL.test(projectId) &&
    // `xn--` and the like have a meaning of their own.
    projectId.slice(2, 4) !== '--' &&
    !RESERVED.has(projectId);
  if (usable && !taken) return projectId;
  const clean = projectId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 50)
    .replace(/^-+|-+$/g, '');
  const hash = createHash('sha256')
    .update(JSON.stringify([orgId, projectId]))
    .digest('hex');
  return `${clean || 'app'}-${hash.slice(0, 8)}`;
}

export function getAddressLabel(key: ProjectKey): string | null {
  return (getOrgsDb()
    .prepare('SELECT label FROM production_addresses WHERE org_id = ? AND project_id = ?')
    .pluck()
    .get(key.orgId, key.projectId) ?? null) as string | null;
}

export const listAddresses = (): Array<ProjectKey & { label: string }> =>
  getOrgsDb()
    .prepare('SELECT org_id AS orgId, project_id AS projectId, label FROM production_addresses')
    .all() as Array<ProjectKey & { label: string }>;

/** The project's label, given to it the first time and kept from then on. */
export function ensureAddressLabel(key: ProjectKey, now = Date.now()): string {
  const db = getOrgsDb();
  return db
    .transaction(() => {
      const known = getAddressLabel(key);
      if (known) return known;
      const isTaken = db.prepare('SELECT 1 FROM production_addresses WHERE label = ?');
      const first = addressLabel(key, false);
      const label = isTaken.get(first) ? addressLabel(key, true) : first;
      db.prepare(
        'INSERT INTO production_addresses (org_id, project_id, label, created_at) VALUES (?, ?, ?, ?)',
      ).run(key.orgId, key.projectId, label, now);
      return label;
    })
    .immediate();
}

// Custom domains

const COLUMNS = {
  state: 'state',
  detail: 'detail',
  since: 'since',
  checkedAt: 'checked_at',
  nextCheckAt: 'next_check_at',
  wrongSince: 'wrong_since',
  liveSince: 'live_since',
} as const;
export type DomainPatch = Partial<Pick<ProductionDomain, keyof typeof COLUMNS>>;

function namesOf(domainId: string): DomainName[] {
  const rows = getOrgsDb()
    .prepare('SELECT * FROM production_domain_names WHERE domain_id = ? ORDER BY redirects')
    .all(domainId) as Row[];
  return rows.map((r) => ({
    hostname: r.hostname,
    redirects: r.redirects === 1,
    claimed: r.claimed === 1,
    ok: r.ok === 1,
    detail: r.detail,
  }));
}

const toDomain = (r: Row): ProductionDomain => ({
  id: r.id,
  orgId: r.org_id,
  projectId: r.project_id,
  hostname: r.hostname,
  state: r.state,
  detail: r.detail,
  since: r.since,
  checkedAt: r.checked_at,
  nextCheckAt: r.next_check_at,
  wrongSince: r.wrong_since,
  liveSince: r.live_since,
  names: namesOf(r.id),
});

const select = (where: string, ...params: unknown[]): ProductionDomain[] =>
  (
    getOrgsDb()
      .prepare(`SELECT * FROM production_domains ${where}`)
      .all(...params) as Row[]
  ).map(toDomain);

export const getDomain = (id: string): ProductionDomain | null =>
  select('WHERE id = ?', id)[0] ?? null;

/** The live one first. */
export const listDomains = ({ orgId, projectId }: ProjectKey): ProductionDomain[] =>
  select(
    "WHERE org_id = ? AND project_id = ? ORDER BY state = 'live' DESC, since DESC",
    orgId,
    projectId,
  );

export const listDueDomains = (now: number): ProductionDomain[] =>
  select(
    "WHERE next_check_at <= ? AND state IN ('checking','issuing','live') ORDER BY next_check_at",
    now,
  );

/** The project that is served, or is about to be, at a hostname. */
export function claimantOf(hostname: string): ProjectKey | null {
  const row = getOrgsDb()
    .prepare(
      `SELECT d.org_id AS orgId, d.project_id AS projectId
         FROM production_domain_names n JOIN production_domains d ON d.id = n.domain_id
        WHERE n.hostname = ? AND n.claimed = 1`,
    )
    .get(hostname) as ProjectKey | undefined;
  return row ?? null;
}

export function insertDomain(
  key: ProjectKey,
  names: ReadonlyArray<{ hostname: string; redirects: boolean }>,
  now: number,
): string {
  const db = getOrgsDb();
  const id = randomUUID();
  db.prepare(
    `INSERT INTO production_domains (id, org_id, project_id, hostname, state, since, next_check_at)
     VALUES (?, ?, ?, ?, 'checking', ?, ?)`,
  ).run(id, key.orgId, key.projectId, names.find((n) => !n.redirects)!.hostname, now, now);
  const add = db.prepare(
    'INSERT INTO production_domain_names (domain_id, hostname, redirects) VALUES (?, ?, ?)',
  );
  for (const n of names) add.run(id, n.hostname, n.redirects ? 1 : 0);
  return id;
}

export function patchDomain(id: string, patch: DomainPatch): void {
  const keys = Object.keys(patch) as Array<keyof typeof COLUMNS>;
  if (!keys.length) return;
  getOrgsDb()
    .prepare(
      `UPDATE production_domains SET ${keys.map((k) => `${COLUMNS[k]} = @${k}`).join(', ')}
        WHERE id = @id`,
    )
    .run({ ...patch, id });
}

export function patchName(
  domainId: string,
  hostname: string,
  { ok, detail }: Pick<DomainName, 'ok' | 'detail'>,
): void {
  getOrgsDb()
    .prepare(
      'UPDATE production_domain_names SET ok = ?, detail = ? WHERE domain_id = ? AND hostname = ?',
    )
    .run(ok ? 1 : 0, detail, domainId, hostname);
}

/** Its names are free for other projects again. */
export function unclaimNames(domainId: string): void {
  getOrgsDb()
    .prepare('UPDATE production_domain_names SET claimed = 0, ok = 0 WHERE domain_id = ?')
    .run(domainId);
}

export function deleteDomain(id: string): void {
  const db = getOrgsDb();
  db.transaction(() => {
    db.prepare('DELETE FROM production_domain_names WHERE domain_id = ?').run(id);
    db.prepare('DELETE FROM production_domain_records WHERE domain_id = ?').run(id);
    db.prepare('DELETE FROM production_domains WHERE id = ?').run(id);
  })();
}

// Records of other modules

/**
 * Show more DNS records beside those for the address, and look each one up with the
 * domain's own checks. The records replace the ones `source` set before; none takes
 * them away. They go with the domain when it is removed.
 */
export function setDomainRecords(
  domainId: string,
  source: string,
  records: readonly DomainRecord[],
): void {
  const db = getOrgsDb();
  db.transaction(() => {
    const before = listDomainRecords(domainId).filter((r) => r.source === source);
    db.prepare('DELETE FROM production_domain_records WHERE domain_id = ? AND source = ?').run(
      domainId,
      source,
    );
    const add = db.prepare(
      `INSERT INTO production_domain_records
         (domain_id, source, type, name, value, purpose, ok, detail)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const r of records) {
      const known = before.find(
        (b) => b.type === r.type && b.name === r.name && b.value === r.value,
      );
      add.run(
        ...[domainId, source, r.type, r.name, r.value, r.purpose],
        ...[known?.ok ? 1 : 0, known?.detail ?? null],
      );
    }
    // Look them up at the next check instead of up to an hour later.
    db.prepare('UPDATE production_domains SET next_check_at = 0 WHERE id = ?').run(domainId);
  })();
}

export function listDomainRecords(domainId: string): StoredDomainRecord[] {
  const rows = getOrgsDb()
    .prepare('SELECT * FROM production_domain_records WHERE domain_id = ? ORDER BY source, rowid')
    .all(domainId) as Row[];
  return rows.map((r) => ({
    source: r.source,
    type: r.type,
    name: r.name,
    value: r.value,
    purpose: r.purpose,
    ok: r.ok === 1,
    detail: r.detail,
  }));
}

export function patchDomainRecord(
  domainId: string,
  r: StoredDomainRecord,
  { ok, detail }: Pick<StoredDomainRecord, 'ok' | 'detail'>,
): void {
  getOrgsDb()
    .prepare(
      `UPDATE production_domain_records SET ok = ?, detail = ?
        WHERE domain_id = ? AND source = ? AND type = ? AND name = ? AND value = ?`,
    )
    .run(ok ? 1 : 0, detail, domainId, r.source, r.type, r.name, r.value);
}

// Changes that wait for a person

const toRequest = (r: Row): DomainRequest => ({
  id: r.id,
  orgId: r.org_id,
  projectId: r.project_id,
  action: r.action,
  hostname: r.hostname,
  askedBy: r.asked_by,
  state: r.state,
  detail: r.detail,
  createdAt: r.created_at,
  endedAt: r.ended_at,
});

export function insertRequest(
  input: Pick<DomainRequest, 'orgId' | 'projectId' | 'action' | 'hostname' | 'askedBy'>,
  now: number,
): string {
  const id = randomUUID();
  getOrgsDb()
    .prepare(
      `INSERT INTO production_domain_requests
         (id, org_id, project_id, action, hostname, asked_by, state, created_at)
       VALUES (@id, @orgId, @projectId, @action, @hostname, @askedBy, 'waiting', @now)`,
    )
    .run({ ...input, id, now });
  return id;
}

export function getRequest(id: string): DomainRequest | null {
  const row = getOrgsDb()
    .prepare('SELECT * FROM production_domain_requests WHERE id = ?')
    .get(id) as Row | undefined;
  return row ? toRequest(row) : null;
}

/** The newest one of a project. */
export function latestRequest({ orgId, projectId }: ProjectKey): DomainRequest | null {
  const row = getOrgsDb()
    .prepare(
      `SELECT * FROM production_domain_requests WHERE org_id = ? AND project_id = ?
        ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(orgId, projectId) as Row | undefined;
  return row ? toRequest(row) : null;
}

/** False when it had ended already. */
export function endRequest(
  id: string,
  state: 'done' | 'denied' | 'failed',
  detail: string | null,
  now = Date.now(),
): boolean {
  return (
    getOrgsDb()
      .prepare(
        `UPDATE production_domain_requests SET state = ?, detail = ?, ended_at = ?
          WHERE id = ? AND state = 'waiting'`,
      )
      .run(state, detail, now, id).changes === 1
  );
}

export function deleteRequest(id: string): void {
  getOrgsDb().prepare('DELETE FROM production_domain_requests WHERE id = ?').run(id);
}

/** Everything of a deleted project. Its address and domains can be taken again. */
export function purgeProjectDomains(key: ProjectKey): void {
  const db = getOrgsDb();
  db.transaction(() => {
    for (const d of listDomains(key)) deleteDomain(d.id);
    for (const table of ['production_addresses', 'production_domain_requests']) {
      db.prepare(`DELETE FROM ${table} WHERE org_id = ? AND project_id = ?`).run(
        key.orgId,
        key.projectId,
      );
    }
  })();
}

// The edge

export type EdgeStateKey =
  | 'applied_version'
  | 'last_seen_at'
  | 'refused_version'
  | 'refused_error'
  /** What visitors and DNS records need to know, for a Hub that has no edge itself. */
  | 'public'
  | 'app_port'
  /** Of the fingerprints of the Hub's secrets. Kept, so that they stay the same. */
  | 'salt';

export function getEdgeState(key: EdgeStateKey): string | null {
  return (getOrgsDb()
    .prepare('SELECT value FROM production_edge_state WHERE key = ?')
    .pluck()
    .get(key) ?? null) as string | null;
}

export function setEdgeState(key: EdgeStateKey, value: string | null): void {
  const db = getOrgsDb();
  if (value === null) db.prepare('DELETE FROM production_edge_state WHERE key = ?').run(key);
  else {
    db.prepare(
      `INSERT INTO production_edge_state (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(key, value);
  }
}

/** The next port of the range that no app on a host has, or null when all are taken. */
export function nextAppPort(): number | null {
  const inUse = new Set(
    getOrgsDb()
      .prepare(
        'SELECT edge_port FROM production_instances WHERE ended_at IS NULL AND edge_port IS NOT NULL',
      )
      .pluck()
      .all() as number[],
  );
  let port = Number(getEdgeState('app_port') ?? APP_PORT_RANGE.from - 1);
  for (let tries = APP_PORT_RANGE.from; tries <= APP_PORT_RANGE.to; tries++) {
    port = port >= APP_PORT_RANGE.to ? APP_PORT_RANGE.from : port + 1;
    if (!inUse.has(port)) return port;
  }
  return null;
}

/** Take that port. The next ones are given out first, before it comes round again. */
export function takeAppPort(): number | null {
  return getOrgsDb()
    .transaction(() => {
      const port = nextAppPort();
      if (port !== null) setEdgeState('app_port', String(port));
      return port;
    })
    .immediate();
}
