/** The security test data shows each case the QA environment needs. */
import type supertest from 'supertest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getStmts } from '../db.js';
import { createLiveSiteScanner, signInRoutesOf } from '../security-audit/live-site/scanner.js';
import { runAllSecurityScans } from '../security-audit/run-all.js';
import { checkLiveSite } from '../security-audit/live-site/check.js';
import { liveSiteTransport, setLiveSiteTransport } from '../security-audit/live-site/transport.js';
import { findProject } from '../project-model.js';
import { fixOutcome, mergeOfFinding } from '../security-fix-outcome.js';
import { cardIsDone, findingCard, listFindingWork } from '../security-findings.js';
import { autonomy } from '../test/autonomy.js';
import { createProject, getRequest } from '../test/helpers.js';
import { parseFeatureMap } from '../feature-map.js';
import { createUser } from '../users-store.js';
import { createCheckout } from './bulk/create-hub.js';
import {
  SECURITY_PROJECTS,
  commitFeatureMap,
  seedSecurity,
  startSecurityStandIns,
  type SeedSecurity,
} from './security.js';

let request: supertest.Agent;
let root: string;
const DAY = 86_400_000;

async function make(kind: SeedSecurity) {
  const id = SECURITY_PROJECTS[kind];
  const cwd = path.join(root, id);
  if (findProject(id)) return { id, cwd };
  createCheckout(cwd, id);
  await createProject({ id, name: id, cwd });
  const owner = createUser({ username: `${kind}@example.com`, passwordHash: 'h' }).id;
  findProject(id)!.autonomy = autonomy({ ownerUserId: owner });
  seedSecurity(kind);
  seedSecurity(kind);
  return { id, cwd };
}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  request = await getRequest();
  root = mkdtempSync(path.join(tmpdir(), 'security-fixture-'));
  startSecurityStandIns(() => {});
}, 60_000);
afterAll(() => {
  setLiveSiteTransport(liveSiteTransport())();
  vi.useRealTimers();
});

const live = (id: string, signInRoutes: string[] = []) =>
  checkLiveSite(
    { origins: [`https://${id}.example-apps.com`], signInRoutes },
    { transport: liveSiteTransport(), pauseMs: 0 },
  ).then((r) => r.findings.map((f) => f.ruleId).sort());

describe('the security test data', () => {
  it('has a site with each problem, and no problem elsewhere', async () => {
    expect(await live(SECURITY_PROJECTS.deploy)).toEqual([
      'hsts-missing',
      'session-cookie-not-secure',
    ]);
    expect(await live(SECURITY_PROJECTS.critical, ['/api/orders'])).toEqual([
      'data-without-sign-in',
    ]);
    expect(await live('self-running-active')).toEqual([]);
  });

  it('marks the route in a feature map the scanner reads', async () => {
    const cwd = path.join(root, 'map');
    createCheckout(cwd, 'map');
    commitFeatureMap(cwd);
    const text = execFileSync('git', ['show', 'HEAD:.agent-hub/features.yaml'], { cwd }).toString();
    const parsed = parseFeatureMap(text);
    expect(parsed.ok && parsed.map.features[0]).toMatchObject({ requiresSignIn: true });
    expect(await signInRoutesOf('no-such-project')).toBeNull();
  });

  it('has one critical finding with its card on the paused and the capped project', async () => {
    for (const kind of ['paused', 'capped'] as const) {
      const { id } = await make(kind);
      expect(listFindingWork(id)).toMatchObject([
        { severity: 'critical', fix_state: 'waiting', card_id: expect.any(String) },
      ]);
    }
  });

  it('has a merged fix for each way one can stand', async () => {
    const outcomes: Record<string, unknown> = {};
    for (const kind of [
      ...(['refound', 'undeployed', 'unscanned', 'neverdeployed', 'oldscan'] as const),
    ]) {
      const { id } = await make(kind);
      const [row] = listFindingWork(id);
      const card = findingCard(row!)!;
      expect(row).toMatchObject({ severity: 'critical', status: 'open', fix_state: 'running' });
      expect(cardIsDone(card)).toBe(true);
      outcomes[kind] = await fixOutcome(() => ({
        ...{ projectId: id, findingId: row!.finding_id, lastSeenAt: row!.last_seen_at },
        ...{ merge: mergeOfFinding(row!, card)!, hold: null, canScan: true, now: Date.now() },
      }));
    }
    expect(outcomes).toMatchObject({
      refound: { kind: 'still_found' },
      undeployed: { kind: 'waiting', scan: false },
      unscanned: { kind: 'waiting', note: expect.stringContaining('is live'), scan: true },
      neverdeployed: { kind: 'not_live' },
      oldscan: { kind: 'waiting', scan: true },
    });
  });

  it('finds the same problem again when a person scans the one with the old scan', async () => {
    const { id } = await make('oldscan');
    const before = listFindingWork(id);
    await runAllSecurityScans(
      {
        ...{ stmts: getStmts(), broadcast: () => {}, log: () => {} },
        scanners: [
          createLiveSiteScanner({
            ...{ origins: () => [`https://${id}.example-apps.com`], pauseMs: 0 },
            signInRoutes: async () => ['/api/orders'],
          }),
        ],
      },
      { project: findProject(id)!, categories: ['live_site'], trigger: 'manual' },
    );
    const after = listFindingWork(id);
    expect(after.map((f) => f.finding_id)).toEqual(before.map((f) => f.finding_id));
    const [row] = after;
    expect(row!.last_seen_at).toBeGreaterThan(before[0]!.last_seen_at);
    const outcome = await fixOutcome(() => ({
      ...{ projectId: id, findingId: row!.finding_id, lastSeenAt: row!.last_seen_at },
      ...{ merge: mergeOfFinding(row!, findingCard(row!)!)!, hold: null, canScan: true },
      now: Date.now(),
    }));
    expect(outcome).toMatchObject({ kind: 'not_live' });
  });

  it('has a fix no scan confirmed, and only the one with a readable map can be confirmed', async () => {
    const shown = async (id: string) => {
      const url = `/api/projects/${id}/security-audit/findings`;
      const read = async (query: string) => (await request.get(url + query).expect(200)).body;
      const [open, fixed] = [await read('?status=open'), await read('?status=fixed')];
      const { critical } = open.countsByCategory.live_site;
      return { critical, open: open.findings, fixed: fixed.findings.length };
    };
    for (const kind of ['unconfirmed', 'confirmable'] as const) {
      const { id, cwd } = await make(kind);
      expect(await shown(id)).toMatchObject({
        ...{ critical: 1, fixed: 0 },
        open: [{ resource: '/api/orders', tracking: { scanStatus: 'fixed' } }],
      });
      const [{ tracking }] = (await shown(id)).open;
      expect(tracking.state).toBe('fix_unverified');
      expect(tracking.scans.map((s: { result: string }) => s.result)).toEqual(
        kind === 'unconfirmed' ? ['rule_skipped', 'not_found'] : ['not_found'],
      );
      commitFeatureMap(cwd, kind);
      const text = execFileSync('git', ['show', 'HEAD:.agent-hub/features.yaml'], { cwd });
      const readable = parseFeatureMap(text.toString()).ok;
      expect(readable).toBe(kind === 'confirmable');
      await runAllSecurityScans(
        {
          ...{ stmts: getStmts(), broadcast: () => {}, log: () => {} },
          scanners: [
            createLiveSiteScanner({
              ...{ origins: () => [`https://${id}.example-apps.com`], pauseMs: 0 },
              signInRoutes: async () => (readable ? ['/api/orders'] : null),
            }),
          ],
        },
        { project: findProject(id)!, categories: ['live_site'], trigger: 'manual' },
      );
      const row = listFindingWork(id)[0]!;
      const outcome = await fixOutcome(() => ({
        ...{ projectId: id, findingId: row.finding_id, lastSeenAt: row.last_seen_at },
        ...{ merge: mergeOfFinding(row, findingCard(row)!)!, hold: null, canScan: true },
        now: Date.now(),
      }));
      expect(outcome!.kind).toBe(readable ? 'fixed' : 'waiting');
      expect(await shown(id)).toMatchObject({ critical: 1, fixed: 0 });
    }
  });

  it('has a week of evidence, and a scan and a deploy before it', async () => {
    const { id } = await make('evidence');
    const today = Math.floor(Date.now() / DAY) * DAY;
    const monday = today - ((new Date(today).getUTCDay() + 6) % 7) * DAY;
    const kinds = async (from: number, to: number) => {
      const day = (at: number) => new Date(at).toISOString().slice(0, 10);
      const url = `/api/projects/${id}/evidence-log?from=${day(from)}&to=${day(to)}`;
      const { entries } = (await request.get(url).expect(200)).body as {
        entries: Array<{ kind: string; result: string; title: string }>;
      };
      return {
        entries,
        count: (kind: string) => entries.filter((e) => e.kind === kind).length,
      };
    };
    const week = await kinds(monday - 7 * DAY, monday);
    expect(week.count('scan')).toBe(2);
    expect(week.entries.filter((e) => e.kind === 'change').map((e) => [e.title, e.result])).toEqual(
      [
        ['#1 Reserve a table on the start page', 'Merged'],
        ['#2 Show opening hours on the start page', 'Merged, no checks recorded'],
      ],
    );
    expect(week.entries.some((e) => e.title.startsWith('Rollback'))).toBe(true);
    expect(week.entries.filter((e) => e.kind === 'approval').map((e) => e.result)).toEqual([
      'Allowed',
      'Denied',
    ]);
    const before = await kinds(monday - 14 * DAY, monday - 7 * DAY);
    expect([before.count('scan'), before.count('deploy')]).toEqual([1, 1]);
  });
});
