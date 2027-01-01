/** A Hub with a production edge, its database in a folder of its own, for tests. */
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { vi } from 'vitest';
import config from '../config.js';
import { initDb } from '../db.js';
import { getActiveOrgId, initOrgsDb, setOrgsDbPathForTests } from '../orgs.js';
import type { DnsLookup } from '../preview/production-dns-check.js';
import { ensureAddressLabel } from '../preview/production-domains-store.js';
import {
  insertInstance,
  patchInstance,
  setCurrentInstanceId,
} from '../preview/production-environment-store.js';

export const EDGE_ENV: Record<string, string> = {
  AGENT_HUB_PRODUCTION_EDGE_APPS_BASE: 'example-apps.com',
  AGENT_HUB_PRODUCTION_EDGE_IPV4: '203.0.113.10',
  AGENT_HUB_PRODUCTION_EDGE_IPV6: '2001:db8::a',
  AGENT_HUB_PRODUCTION_EDGE_ACME_EMAIL: 'ops@example.com',
  AGENT_HUB_PRODUCTION_EDGE_ZONE_ID: 'Z1',
  AGENT_HUB_PRODUCTION_EDGE_REGION: 'us-east-2',
  AGENT_HUB_PRODUCTION_EDGE_TOKEN: 'edge-token',
};

const set = (key: string, value: unknown) =>
  Object.defineProperty(config, key, { value, writable: true, configurable: true });

export function setUpEdgeHub(): { tearDown: () => void } {
  const dir = mkdtempSync(path.join(tmpdir(), 'edge-hub-'));
  setOrgsDbPathForTests(path.join(dir, 'orgs.db'));
  initOrgsDb();
  initDb(dir);
  const before = { publicUrl: config.publicUrl, preview: config.previewSubdomainBase };
  set('publicUrl', 'https://hub.agenthub.dev');
  set('previewSubdomainBase', 'preview.hub.agenthub.dev');
  for (const [name, value] of Object.entries(EDGE_ENV)) vi.stubEnv(name, value);
  return {
    tearDown: () => {
      set('publicUrl', before.publicUrl);
      set('previewSubdomainBase', before.preview);
      vi.unstubAllEnvs();
      setOrgsDbPathForTests(null);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** An app that runs, as its host would have reported it. */
export function runningApp(
  projectId: string,
  port: number,
  id = `run-${projectId}`,
  slot = 'live',
): string {
  const orgId = getActiveOrgId();
  insertInstance({
    ...{ id, orgId, projectId, slot, size: 'small', commitSha: 'c'.repeat(40) },
    ...{ imageId: id, copyPlanOf: null, startedBy: null, now: 1 },
  });
  patchInstance(id, { state: 'live', edgeHost: '10.0.153.7', edgePort: port });
  setCurrentInstanceId(orgId, projectId, id);
  ensureAddressLabel({ orgId, projectId });
  return id;
}

type RecordType = 'A' | 'AAAA' | 'CNAME' | 'TXT' | 'CAA';
type Zone = Record<string, Partial<Record<RecordType, string[]>> | 'fails'>;

/** Name servers that know `zone`. A name in it can be changed while a test goes on. */
export function fakeDns(zone: Zone): DnsLookup {
  const at = (name: string) => {
    const entry = zone[name];
    if (entry === 'fails') throw Object.assign(new Error('timeout'), { code: 'ETIMEOUT' });
    return entry;
  };
  const ask = async (name: string, type: RecordType) => {
    const own = at(name);
    // As a resolver does: the addresses at the end of a CNAME.
    const target = type !== 'CNAME' && own?.CNAME?.[0];
    const entry = target ? at(target) : own;
    const found = entry?.[type];
    if (!found) throw Object.assign(new Error('none'), { code: entry ? 'ENODATA' : 'ENOTFOUND' });
    return found;
  };
  return {
    resolve4: (n) => ask(n, 'A'),
    resolve6: (n) => ask(n, 'AAAA'),
    resolveCname: (n) => ask(n, 'CNAME'),
    resolveTxt: async (n) => (await ask(n, 'TXT')).map((t) => [t.slice(0, 5), t.slice(5)]),
    resolveMx: async () => [],
    resolveCaa: async (n) => (await ask(n, 'CAA')).map((issue) => ({ critical: 0, issue })),
  };
}
