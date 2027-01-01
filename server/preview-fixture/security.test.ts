/** The security test data shows each case the QA environment needs. */
import type supertest from 'supertest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { signInRoutesOf } from '../security-audit/live-site/scanner.js';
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

  it('has a fix that did not work, and one that was not deployed yet', async () => {
    const outcomes = [];
    for (const kind of ['refound', 'undeployed'] as const) {
      const { id } = await make(kind);
      const [row] = listFindingWork(id);
      const card = findingCard(row!)!;
      expect(row).toMatchObject({ severity: 'critical', status: 'open', fix_state: 'running' });
      expect(cardIsDone(card)).toBe(true);
      outcomes.push(await fixOutcome(row!, mergeOfFinding(row!, card)!, Date.now()));
    }
    expect(outcomes).toEqual(['still_found', 'pending']);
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
