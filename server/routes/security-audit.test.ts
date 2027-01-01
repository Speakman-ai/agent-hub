import '../test/setup.js';
import express from 'express';
import request from 'supertest';
import Database from 'better-sqlite3';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import createSecurityAuditRoutes from './security-audit.js';
import {
  SECURITY_AUDIT_SCHEMA,
  createSecurityAuditStore,
  type SecurityAuditStore,
} from '../security-audit/findings-store.js';
import {
  SECURITY_SCAN_SCHEMA,
  createScanFindingsStore,
  type ScanFindingsStore,
} from '../security-audit/scan-findings-store.js';
import { SecurityScanError } from '../security-audit/run.js';
import {
  __resetSecurityScanLocks,
  securityScanInProgress,
  whenSecurityScanIdle,
} from '../security-audit/run-all.js';
import type { Scanner } from '../security-audit/scan-types.js';
import type { RouteDeps, Project } from '../types.js';

// NonNullable: the 2nd param is optional (has a default), so Parameters<>[1]
// includes `undefined`; strip it before indexing so the field types resolve to
// the real option types rather than `undefined`.
type RouteOpts = NonNullable<Parameters<typeof createSecurityAuditRoutes>[1]>;

function makeApp(opts: {
  store?: SecurityAuditStore;
  scanStore?: ScanFindingsStore;
  runScan?: RouteOpts['runScan'];
  dispatchFixSession?: RouteOpts['dispatchFixSession'];
  dispatchScanFixSession?: RouteOpts['dispatchScanFixSession'];
  dispatchScanBatchSession?: RouteOpts['dispatchScanBatchSession'];
  runAllDeps?: RouteOpts['runAllDeps'];
  checkTools?: RouteOpts['checkTools'];
  broadcast?: ReturnType<typeof vi.fn>;
  findProject?: (id: string) => Project | null;
  /** Wire a native PR service into the route deps (kept for scan-path parity). */
  nativePr?: unknown;
  /** Override the project's gitHost (defaults to 'agenthub'). */
  gitHost?: string;
  /** Role stamped on the request (authMiddleware does this in production). */
  role?: 'Owner' | 'Admin' | 'User' | null;
}): express.Express {
  const project = {
    id: 'p1',
    name: 'P1',
    gitHost: opts.gitHost ?? 'agenthub',
  } as unknown as Project;
  const deps = {
    stmts: {} as RouteDeps['stmts'],
    broadcast: opts.broadcast ?? vi.fn(),
    findProject: opts.findProject ?? ((id: string) => (id === 'p1' ? project : null)),
    nativePr: opts.nativePr,
    config: {} as RouteDeps['config'],
    findAgent: vi.fn(),
    handleChat: vi.fn(),
  } as unknown as RouteDeps;
  const app = express();
  app.use(express.json());
  // Stand in for authMiddleware: stamp the caller's role + user id. Defaults to
  // Owner so the Admin-gated mutating routes pass unless a test lowers it.
  const role = opts.role === undefined ? 'Owner' : opts.role;
  app.use((req, _res, next) => {
    if (role) (req as unknown as { authRole: string }).authRole = role;
    (req as unknown as { authUserId: string }).authUserId = 'u1';
    next();
  });
  app.use(
    createSecurityAuditRoutes(deps, {
      store: opts.store,
      scanStore: opts.scanStore ?? scanStore,
      runScan: opts.runScan,
      dispatchFixSession: opts.dispatchFixSession,
      dispatchScanFixSession: opts.dispatchScanFixSession,
      dispatchScanBatchSession: opts.dispatchScanBatchSession,
      runAllDeps: opts.runAllDeps,
      checkTools: opts.checkTools,
    }),
  );
  return app;
}

/**
 * A fake `dispatchSecurityFixSession` that records its calls. Returns a session
 * result for a non-empty finding batch; `null` for an empty batch (mirroring
 * the real "nothing to do" contract). Set `noAgent` to simulate a roster with
 * no eligible agent (null even for a non-empty batch → route 409). Set `reused`
 * to simulate the idempotency guard returning an already-running session.
 */
function fakeDispatch(opts: { noAgent?: boolean; reused?: boolean } = {}) {
  const calls: Array<{ findings: unknown[]; ownerUserId: unknown }> = [];
  const dispatchFixSession = vi.fn(
    (_deps: unknown, args: { findings: unknown[]; ownerUserId?: unknown }) => {
      calls.push({
        findings: args.findings,
        ownerUserId: args.ownerUserId ?? null,
      });
      if (opts.noAgent || args.findings.length === 0) return null;
      return {
        sessionId: 'sess-1',
        agentId: 'dev-1',
        findingCount: args.findings.length,
        reused: opts.reused === true,
        session: { id: 'sess-1', name: '[Security fix]' },
      };
    },
  ) as unknown as RouteOpts['dispatchFixSession'];
  return { dispatchFixSession, calls };
}

let db: Database.Database;
let store: SecurityAuditStore;
let scanStore: ScanFindingsStore;

beforeEach(() => {
  db = new Database(':memory:');
  db.exec(SECURITY_AUDIT_SCHEMA);
  db.exec(SECURITY_SCAN_SCHEMA);
  store = createSecurityAuditStore(db);
  scanStore = createScanFindingsStore(db);
});

describe('GET /security-audit/findings', () => {
  it('404s for an unknown project', async () => {
    const app = makeApp({ store });
    await request(app).get('/api/projects/nope/security-audit/findings').expect(404);
  });

  it('returns findings and open severity counts', async () => {
    store.recordScanResults({
      projectId: 'p1',
      scannedManifests: ['package-lock.json'],
      findings: [
        {
          dependency: {
            ecosystem: 'npm',
            name: 'lodash',
            version: '4.17.11',
            manifestPath: 'package-lock.json',
          },
          advisory: {
            id: 'GHSA-a',
            summary: 's',
            severity: 'critical',
            aliases: [],
            fixedVersion: '4.17.21',
            url: '',
          },
        },
      ],
      ref: 'main',
      now: 1000,
    });
    const app = makeApp({ store });
    const res = await request(app).get('/api/projects/p1/security-audit/findings').expect(200);
    expect(res.body.findings).toHaveLength(1);
    expect(res.body.findings[0]).toMatchObject({ package_name: 'lodash', severity: 'critical' });
    expect(res.body.openCounts).toMatchObject({ critical: 1, high: 0 });
    // The internal persistence marker must NOT leak into the public DTO.
    expect(res.body.findings[0]).not.toHaveProperty('last_scan_id');
  });

  it('rejects an invalid status filter with 400 instead of returning all findings', async () => {
    store.recordScanResults({
      projectId: 'p1',
      scannedManifests: ['package-lock.json'],
      findings: [
        {
          dependency: {
            ecosystem: 'npm',
            name: 'lodash',
            version: '4.17.11',
            manifestPath: 'package-lock.json',
          },
          advisory: {
            id: 'GHSA-a',
            summary: 's',
            severity: 'high',
            aliases: [],
            fixedVersion: null,
            url: '',
          },
        },
      ],
      ref: 'main',
      now: 1000,
    });
    const app = makeApp({ store });
    // A typo must 400, not silently fall through to "no filter".
    await request(app)
      .get('/api/projects/p1/security-audit/findings?status=dismisssed')
      .expect(400);
  });

  it('filters by status', async () => {
    store.recordScanResults({
      projectId: 'p1',
      scannedManifests: ['package-lock.json'],
      findings: [
        {
          dependency: {
            ecosystem: 'npm',
            name: 'a',
            version: '1.0.0',
            manifestPath: 'package-lock.json',
          },
          advisory: {
            id: 'A',
            summary: 's',
            severity: 'high',
            aliases: [],
            fixedVersion: null,
            url: '',
          },
        },
      ],
      ref: 'main',
      now: 1000,
    });
    const app = makeApp({ store });
    await request(app)
      .get('/api/projects/p1/security-audit/findings?status=dismissed')
      .expect(200)
      .expect((r) => {
        expect(r.body.findings).toEqual([]);
      });
    await request(app)
      .get('/api/projects/p1/security-audit/findings?status=open')
      .expect(200)
      .expect((r) => {
        expect(r.body.findings).toHaveLength(1);
      });
  });
});

describe('POST /security-audit/scan', () => {
  it('delegates to the scan orchestrator and returns a summary', async () => {
    const runScan = vi.fn().mockResolvedValue({
      ref: 'main',
      dryRun: false,
      scannedManifests: ['package-lock.json'],
      failedManifests: ['broken/package-lock.json'],
      truncated: true,
      dependencyCount: 42,
      vulnerableFindings: 5,
      summary: {
        newFindings: [{ id: 'x' }],
        reopenedFindings: [{ id: 'y' }],
        updated: 3,
        fixed: 1,
        suppressed: 0,
      },
      cardId: 'card-1',
    });
    const app = makeApp({ store, runScan });
    const res = await request(app)
      .post('/api/projects/p1/security-audit/scan')
      .send({})
      .expect(200);
    expect(res.body).toMatchObject({
      ref: 'main',
      dryRun: false,
      scannedManifests: ['package-lock.json'],
      failedManifests: ['broken/package-lock.json'],
      truncated: true,
      dependencyCount: 42,
      vulnerableFindings: 5,
      newFindings: 1,
      reopened: 1,
      updated: 3,
      fixed: 1,
      cardId: 'card-1',
    });
    expect(runScan).toHaveBeenCalledOnce();
    const callArgs = runScan.mock.calls[0][1];
    expect(callArgs.project.id).toBe('p1');
  });

  it('requires the Admin role: a User is 403 and the scan never runs', async () => {
    const runScan = vi.fn();
    const app = makeApp({ store, runScan, role: 'User' });
    await request(app).post('/api/projects/p1/security-audit/scan').send({}).expect(403);
    expect(runScan).not.toHaveBeenCalled();
  });

  it('rejects a malformed or typo body with 400 and does NOT run the scan', async () => {
    const runScan = vi.fn();
    const app = makeApp({ store, runScan });
    // ref must be a string → reject 123.
    await request(app).post('/api/projects/p1/security-audit/scan').send({ ref: 123 }).expect(400);
    // generateCard must be a boolean → reject "false".
    await request(app)
      .post('/api/projects/p1/security-audit/scan')
      .send({ generateCard: 'false' })
      .expect(400);
    // A typo'd unknown key must 400 (strict), not be silently stripped and then
    // fall through to creating a card.
    await request(app)
      .post('/api/projects/p1/security-audit/scan')
      .send({ generateCards: false })
      .expect(400);
    expect(runScan).not.toHaveBeenCalled();
  });

  it('passes a validated generateCard:false through to the orchestrator', async () => {
    const runScan = vi.fn().mockResolvedValue({
      ref: 'main',
      scannedManifests: [],
      failedManifests: [],
      truncated: false,
      dependencyCount: 0,
      summary: { newFindings: [], reopenedFindings: [], updated: 0, fixed: 0, suppressed: 0 },
      cardId: null,
    });
    const app = makeApp({ store, runScan });
    await request(app)
      .post('/api/projects/p1/security-audit/scan')
      .send({ generateCard: false, ref: 'dev' })
      .expect(200);
    expect(runScan.mock.calls[0][1]).toMatchObject({ ref: 'dev', generateCard: false });
  });

  it('maps a SecurityScanError to 409', async () => {
    const runScan = vi.fn().mockRejectedValue(new SecurityScanError('not hosted', 'not_hosted'));
    const app = makeApp({ store, runScan });
    const res = await request(app)
      .post('/api/projects/p1/security-audit/scan')
      .send({})
      .expect(409);
    expect(res.body.error).toBe('not hosted');
  });

  it('maps a bad-ref SecurityScanError to 400', async () => {
    const runScan = vi.fn().mockRejectedValue(new SecurityScanError('Unknown ref "x"', 'bad_ref'));
    const app = makeApp({ store, runScan });
    const res = await request(app)
      .post('/api/projects/p1/security-audit/scan')
      .send({ ref: 'x' })
      .expect(400);
    expect(res.body.error).toContain('Unknown ref');
  });

  it('maps an unexpected error to 500', async () => {
    const runScan = vi.fn().mockRejectedValue(new Error('boom\nstack'));
    const app = makeApp({ store, runScan });
    const res = await request(app)
      .post('/api/projects/p1/security-audit/scan')
      .send({})
      .expect(500);
    expect(res.body.error).toContain('boom');
  });

  it('autofix (autoPr:true) dispatches a session over the open findings after a real scan', async () => {
    // Pre-seed an open finding the post-scan dispatch will pick up. The scan
    // orchestrator is mocked (non-dry-run) so we exercise only the route's
    // dispatch wiring, not OSV/git.
    store.recordScanResults({
      projectId: 'p1',
      scannedManifests: ['package-lock.json'],
      findings: [
        {
          dependency: {
            ecosystem: 'npm',
            name: 'lodash',
            version: '4.17.11',
            manifestPath: 'package-lock.json',
          },
          advisory: {
            id: 'GHSA-a',
            summary: 's',
            severity: 'high',
            aliases: [],
            fixedVersion: '4.17.21',
            url: '',
          },
        },
      ],
      ref: 'main',
      now: 1000,
    });
    const runScan = vi.fn().mockResolvedValue({
      ref: 'main',
      dryRun: false,
      scannedManifests: ['package-lock.json'],
      failedManifests: [],
      truncated: false,
      dependencyCount: 1,
      vulnerableFindings: 1,
      summary: { newFindings: [], reopenedFindings: [], updated: 0, fixed: 0, suppressed: 0 },
      cardId: null,
    });
    const { dispatchFixSession, calls } = fakeDispatch();
    const app = makeApp({ store, runScan, dispatchFixSession });
    const res = await request(app)
      .post('/api/projects/p1/security-audit/scan')
      .send({ autoPr: true })
      .expect(200);
    expect(res.body.fixSession).toMatchObject({ sessionId: 'sess-1', findingCount: 1 });
    expect(calls).toHaveLength(1);
    expect(calls[0].findings).toHaveLength(1);
  });

  it('does NOT dispatch a session on a dry-run scan even when autoPr:true', async () => {
    const runScan = vi.fn().mockResolvedValue({
      ref: 'dev',
      dryRun: true,
      scannedManifests: [],
      failedManifests: [],
      truncated: false,
      dependencyCount: 0,
      vulnerableFindings: 0,
      summary: { newFindings: [], reopenedFindings: [], updated: 0, fixed: 0, suppressed: 0 },
      cardId: null,
    });
    const { dispatchFixSession, calls } = fakeDispatch();
    const app = makeApp({ store, runScan, dispatchFixSession });
    const res = await request(app)
      .post('/api/projects/p1/security-audit/scan')
      .send({ autoPr: true, ref: 'dev' })
      .expect(200);
    expect(res.body.fixSession).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('a plain rescan (no autoPr) never dispatches a session', async () => {
    const runScan = vi.fn().mockResolvedValue({
      ref: 'main',
      dryRun: false,
      scannedManifests: [],
      failedManifests: [],
      truncated: false,
      dependencyCount: 0,
      vulnerableFindings: 0,
      summary: { newFindings: [], reopenedFindings: [], updated: 0, fixed: 0, suppressed: 0 },
      cardId: null,
    });
    const { dispatchFixSession, calls } = fakeDispatch();
    const app = makeApp({ store, runScan, dispatchFixSession });
    const res = await request(app)
      .post('/api/projects/p1/security-audit/scan')
      .send({})
      .expect(200);
    expect(res.body.fixSession).toBeNull();
    expect(calls).toHaveLength(0);
  });
});

describe('POST /security-audit/findings/:id/fix', () => {
  /** Seed one open high finding and return its id. */
  function seedOpen(s: SecurityAuditStore, name = 'lodash', severity = 'high'): string {
    const r = s.recordScanResults({
      projectId: 'p1',
      scannedManifests: ['package-lock.json'],
      findings: [
        {
          dependency: {
            ecosystem: 'npm',
            name,
            version: '4.17.11',
            manifestPath: 'package-lock.json',
          },
          advisory: {
            id: `GHSA-${name}`,
            summary: 'Prototype pollution',
            severity: severity as any,
            aliases: [],
            fixedVersion: '4.17.21',
            url: 'https://example.test/GHSA-a',
          },
        },
      ],
      ref: 'main',
      now: 1000,
    });
    return r.newFindings[0].id;
  }

  it('dispatches a session over ALL open findings and returns 201 with the session', async () => {
    // Two open findings recorded in ONE scan (a second scan would sweep the
    // first as vanished/fixed). The clicked row is lodash; the batch covers both.
    const seeded = store.recordScanResults({
      projectId: 'p1',
      scannedManifests: ['package-lock.json'],
      findings: ['lodash', 'express'].map((name) => ({
        dependency: {
          ecosystem: 'npm' as const,
          name,
          version: '4.17.11',
          manifestPath: 'package-lock.json',
        },
        advisory: {
          id: `GHSA-${name}`,
          summary: 's',
          severity: 'high' as any,
          aliases: [],
          fixedVersion: '4.17.21',
          url: '',
        },
      })),
      ref: 'main',
      now: 1000,
    });
    const id = seeded.newFindings.find((f) => f.package_name === 'lodash')!.id;
    const { dispatchFixSession, calls } = fakeDispatch();
    const app = makeApp({ store, dispatchFixSession });
    const res = await request(app)
      .post(`/api/projects/p1/security-audit/findings/${id}/fix`)
      .send()
      .expect(201);
    expect(res.body).toMatchObject({ sessionId: 'sess-1', agentId: 'dev-1', findingCount: 2 });
    expect(res.body.session).toMatchObject({ id: 'sess-1' });
    // Every open finding was handed to the session (not just the clicked row),
    // with no severity threshold and the caller as owner.
    expect(calls).toHaveLength(1);
    expect(calls[0].findings).toHaveLength(2);
    expect(calls[0].ownerUserId).toBe('u1');
  });

  it('returns 200 (not 201) when an already-running fix session is reused', async () => {
    const r = store.recordScanResults({
      projectId: 'p1',
      scannedManifests: ['package-lock.json'],
      findings: [
        {
          dependency: {
            ecosystem: 'npm',
            name: 'lodash',
            version: '4.17.11',
            manifestPath: 'package-lock.json',
          },
          advisory: {
            id: 'GHSA-a',
            summary: 's',
            severity: 'high',
            aliases: [],
            fixedVersion: '4.17.21',
            url: '',
          },
        },
      ],
      ref: 'main',
      now: 1000,
    });
    const { dispatchFixSession } = fakeDispatch({ reused: true });
    const app = makeApp({ store, dispatchFixSession });
    const res = await request(app)
      .post(`/api/projects/p1/security-audit/findings/${r.newFindings[0].id}/fix`)
      .send()
      .expect(200);
    expect(res.body).toMatchObject({ sessionId: 'sess-1', reused: true });
  });

  it('dispatches even for a finding with no published fix (a check is a valid outcome)', async () => {
    const r = store.recordScanResults({
      projectId: 'p1',
      scannedManifests: ['package-lock.json'],
      findings: [
        {
          dependency: {
            ecosystem: 'npm',
            name: 'lodash',
            version: '4.17.11',
            manifestPath: 'package-lock.json',
          },
          advisory: {
            id: 'GHSA-a',
            summary: 's',
            severity: 'high',
            aliases: [],
            fixedVersion: null,
            url: '',
          },
        },
      ],
      ref: 'main',
      now: 1000,
    });
    const { dispatchFixSession, calls } = fakeDispatch();
    const app = makeApp({ store, dispatchFixSession });
    await request(app)
      .post(`/api/projects/p1/security-audit/findings/${r.newFindings[0].id}/fix`)
      .send()
      .expect(201);
    expect(calls[0].findings).toHaveLength(1);
  });

  it('dispatches for a non-npm (pip) finding — sessions are not npm-only', async () => {
    const r = store.recordScanResults({
      projectId: 'p1',
      scannedManifests: ['requirements.txt'],
      findings: [
        {
          dependency: {
            ecosystem: 'pip',
            name: 'django',
            version: '3.2.0',
            manifestPath: 'requirements.txt',
          },
          advisory: {
            id: 'GHSA-dj',
            summary: 'sql injection',
            severity: 'high',
            aliases: [],
            fixedVersion: '3.2.18',
            url: '',
          },
        },
      ],
      ref: 'main',
      now: 1000,
    });
    const { dispatchFixSession } = fakeDispatch();
    const app = makeApp({ store, dispatchFixSession });
    await request(app)
      .post(`/api/projects/p1/security-audit/findings/${r.newFindings[0].id}/fix`)
      .send()
      .expect(201);
  });

  it('409s when the project is not Hub-hosted', async () => {
    const id = seedOpen(store);
    const app = makeApp({
      store,
      gitHost: 'github',
      dispatchFixSession: fakeDispatch().dispatchFixSession,
    });
    await request(app)
      .post(`/api/projects/p1/security-audit/findings/${id}/fix`)
      .send()
      .expect(409);
  });

  it('409s when no eligible agent is available to run the session', async () => {
    const id = seedOpen(store);
    const { dispatchFixSession } = fakeDispatch({ noAgent: true });
    const app = makeApp({ store, dispatchFixSession });
    const res = await request(app)
      .post(`/api/projects/p1/security-audit/findings/${id}/fix`)
      .send()
      .expect(409);
    expect(res.body.error).toMatch(/no agent/i);
  });

  it('409s when the finding is already dismissed (not open)', async () => {
    const id = seedOpen(store);
    store.dismissFinding({ projectId: 'p1', id, reason: null, createdBy: null, suppress: true });
    const { dispatchFixSession, calls } = fakeDispatch();
    const app = makeApp({ store, dispatchFixSession });
    await request(app)
      .post(`/api/projects/p1/security-audit/findings/${id}/fix`)
      .send()
      .expect(409);
    expect(calls).toHaveLength(0); // never dispatched
  });

  it('404s for an unknown finding id', async () => {
    const app = makeApp({ store, dispatchFixSession: fakeDispatch().dispatchFixSession });
    await request(app).post('/api/projects/p1/security-audit/findings/nope/fix').send().expect(404);
  });

  it('requires the Admin role: a User is 403 and no session is dispatched', async () => {
    const id = seedOpen(store);
    const { dispatchFixSession, calls } = fakeDispatch();
    const app = makeApp({ store, dispatchFixSession, role: 'User' });
    await request(app)
      .post(`/api/projects/p1/security-audit/findings/${id}/fix`)
      .send()
      .expect(403);
    expect(calls).toHaveLength(0);
  });
});

describe('POST /security-audit/fix (batch, by severity)', () => {
  /** Seed one open finding per severity (critical/high/medium). */
  function seedTiers(s: SecurityAuditStore): void {
    const mk = (name: string, severity: string, id: string) => ({
      dependency: {
        ecosystem: 'npm' as const,
        name,
        version: '1.0.0',
        manifestPath: 'package-lock.json',
      },
      advisory: {
        id,
        summary: severity,
        severity: severity as any,
        aliases: [],
        fixedVersion: '2.0.0',
        url: '',
      },
    });
    s.recordScanResults({
      projectId: 'p1',
      scannedManifests: ['package-lock.json'],
      findings: [
        mk('critpkg', 'critical', 'GHSA-crit'),
        mk('highpkg', 'high', 'GHSA-high'),
        mk('medpkg', 'medium', 'GHSA-med'),
      ],
      ref: 'main',
      now: 1000,
    });
  }

  const sevOf = (calls: Array<{ findings: unknown[] }>) =>
    (calls[0].findings as Array<{ severity: string }>).map((f) => f.severity).sort();

  it('dispatches a session over every open finding when no minSeverity is given', async () => {
    seedTiers(store);
    const { dispatchFixSession, calls } = fakeDispatch();
    const app = makeApp({ store, dispatchFixSession });
    const res = await request(app).post('/api/projects/p1/security-audit/fix').send({}).expect(201);
    expect(res.body).toMatchObject({ sessionId: 'sess-1', findingCount: 3 });
    expect(sevOf(calls)).toEqual(['critical', 'high', 'medium']);
  });

  it('minSeverity:high scopes the batch to critical AND high (threshold, not exact)', async () => {
    seedTiers(store);
    const { dispatchFixSession, calls } = fakeDispatch();
    const app = makeApp({ store, dispatchFixSession });
    await request(app)
      .post('/api/projects/p1/security-audit/fix')
      .send({ minSeverity: 'high' })
      .expect(201);
    expect(sevOf(calls)).toEqual(['critical', 'high']);
  });

  it('minSeverity:critical scopes the batch to only the critical finding', async () => {
    seedTiers(store);
    const { dispatchFixSession, calls } = fakeDispatch();
    const app = makeApp({ store, dispatchFixSession });
    await request(app)
      .post('/api/projects/p1/security-audit/fix')
      .send({ minSeverity: 'critical' })
      .expect(201);
    expect(sevOf(calls)).toEqual(['critical']);
  });

  it('returns 200 with a null session when no finding meets the threshold', async () => {
    seedTiers(store);
    // Dismiss every tier except medium, then threshold at critical → nothing.
    for (const f of store.listFindings('p1', { status: 'open' })) {
      if (f.severity !== 'medium') {
        store.dismissFinding({
          projectId: 'p1',
          id: f.id,
          reason: null,
          createdBy: null,
          suppress: true,
        });
      }
    }
    const { dispatchFixSession } = fakeDispatch();
    const app = makeApp({ store, dispatchFixSession });
    const res = await request(app)
      .post('/api/projects/p1/security-audit/fix')
      .send({ minSeverity: 'critical' })
      .expect(200);
    expect(res.body).toMatchObject({ sessionId: null, findingCount: 0, session: null });
  });

  it('400s on an invalid minSeverity', async () => {
    seedTiers(store);
    const app = makeApp({ store, dispatchFixSession: fakeDispatch().dispatchFixSession });
    await request(app)
      .post('/api/projects/p1/security-audit/fix')
      .send({ minSeverity: 'bogus' })
      .expect(400);
  });

  it('400s on an unknown body key (strict schema)', async () => {
    const app = makeApp({ store, dispatchFixSession: fakeDispatch().dispatchFixSession });
    await request(app)
      .post('/api/projects/p1/security-audit/fix')
      .send({ severity: 'high' })
      .expect(400);
  });

  it('409s when the project is not Hub-hosted', async () => {
    seedTiers(store);
    const app = makeApp({
      store,
      gitHost: 'github',
      dispatchFixSession: fakeDispatch().dispatchFixSession,
    });
    await request(app).post('/api/projects/p1/security-audit/fix').send({}).expect(409);
  });

  it('409s when a matching finding exists but no eligible agent is available', async () => {
    seedTiers(store);
    const { dispatchFixSession } = fakeDispatch({ noAgent: true });
    const app = makeApp({ store, dispatchFixSession });
    await request(app).post('/api/projects/p1/security-audit/fix').send({}).expect(409);
  });

  it('404s for an unknown project', async () => {
    const app = makeApp({ store, dispatchFixSession: fakeDispatch().dispatchFixSession });
    await request(app).post('/api/projects/nope/security-audit/fix').send({}).expect(404);
  });

  it('requires the Admin role: a User is 403 and no session is dispatched', async () => {
    seedTiers(store);
    const { dispatchFixSession, calls } = fakeDispatch();
    const app = makeApp({ store, dispatchFixSession, role: 'User' });
    await request(app).post('/api/projects/p1/security-audit/fix').send({}).expect(403);
    expect(calls).toHaveLength(0);
  });
});
describe('POST /security-audit/findings/:id/dismiss', () => {
  it('dismisses a finding and records a suppression by default', async () => {
    const s = store.recordScanResults({
      projectId: 'p1',
      scannedManifests: ['package-lock.json'],
      findings: [
        {
          dependency: {
            ecosystem: 'npm',
            name: 'lodash',
            version: '4.17.11',
            manifestPath: 'package-lock.json',
          },
          advisory: {
            id: 'GHSA-a',
            summary: 's',
            severity: 'high',
            aliases: [],
            fixedVersion: null,
            url: '',
          },
        },
      ],
      ref: 'main',
      now: 1000,
    });
    const app = makeApp({ store });
    const res = await request(app)
      .post(`/api/projects/p1/security-audit/findings/${s.newFindings[0].id}/dismiss`)
      .send({ reason: 'not exploitable' })
      .expect(200);
    expect(res.body.status).toBe('dismissed');
    expect(res.body).not.toHaveProperty('last_scan_id'); // public DTO
    expect(store.listSuppressions('p1')).toHaveLength(1);
  });

  it('rejects a typo key (e.g. "supress") with 400 and records no suppression', async () => {
    const s = store.recordScanResults({
      projectId: 'p1',
      scannedManifests: ['package-lock.json'],
      findings: [
        {
          dependency: {
            ecosystem: 'npm',
            name: 'lodash',
            version: '4.17.11',
            manifestPath: 'package-lock.json',
          },
          advisory: {
            id: 'GHSA-a',
            summary: 's',
            severity: 'high',
            aliases: [],
            fixedVersion: null,
            url: '',
          },
        },
      ],
      ref: 'main',
      now: 1000,
    });
    const app = makeApp({ store });
    await request(app)
      .post(`/api/projects/p1/security-audit/findings/${s.newFindings[0].id}/dismiss`)
      .send({ supress: false }) // typo of `suppress`
      .expect(400);
    expect(store.getFinding('p1', s.newFindings[0].id)?.status).toBe('open');
    expect(store.listSuppressions('p1')).toHaveLength(0);
  });

  it('404s for an unknown finding id', async () => {
    const app = makeApp({ store });
    await request(app)
      .post('/api/projects/p1/security-audit/findings/nope/dismiss')
      .send({})
      .expect(404);
  });

  it('requires the Admin role: a User is 403 and nothing is dismissed', async () => {
    const s = store.recordScanResults({
      projectId: 'p1',
      scannedManifests: ['package-lock.json'],
      findings: [
        {
          dependency: {
            ecosystem: 'npm',
            name: 'lodash',
            version: '4.17.11',
            manifestPath: 'package-lock.json',
          },
          advisory: {
            id: 'GHSA-a',
            summary: 's',
            severity: 'high',
            aliases: [],
            fixedVersion: null,
            url: '',
          },
        },
      ],
      ref: 'main',
      now: 1000,
    });
    const app = makeApp({ store, role: 'User' });
    await request(app)
      .post(`/api/projects/p1/security-audit/findings/${s.newFindings[0].id}/dismiss`)
      .send({ reason: 'x' })
      .expect(403);
    expect(store.getFinding('p1', s.newFindings[0].id)?.status).toBe('open');
    expect(store.listSuppressions('p1')).toHaveLength(0);
  });
});

function seedDependency(now = 1000) {
  return store.recordScanResults({
    projectId: 'p1',
    scannedManifests: ['package-lock.json'],
    findings: [
      {
        dependency: {
          ecosystem: 'npm',
          name: 'lodash',
          version: '4.17.11',
          manifestPath: 'package-lock.json',
        },
        advisory: {
          id: 'GHSA-a',
          summary: 's',
          severity: 'high',
          aliases: [],
          fixedVersion: '4.17.21',
          url: 'https://example.test/GHSA-a',
        },
      },
    ],
    ref: 'main',
    now,
  });
}

function seedScan(now = 2000) {
  const secret = scanStore.recordRun({
    projectId: 'p1',
    scanner: 'gitleaks',
    category: 'secret',
    startedAt: now,
    finishedAt: now,
    result: {
      findings: [
        {
          ruleId: 'github-pat',
          severity: 'critical',
          title: 'GitHub token',
          description: 'Token committed to the repo.',
          filePath: 'config.js',
          line: 3,
          fingerprint: 'config.js:github-pat:abc',
          controls: ['SOC2-CC6.1'],
          snippet: 'ghp_0123456789abcdefghij',
        },
      ],
    },
  });
  const cloud = scanStore.recordRun({
    projectId: 'p1',
    scanner: 'aws',
    category: 'cloud',
    startedAt: now + 1,
    finishedAt: now + 1,
    result: {
      findings: [
        {
          ruleId: 's3-public-access',
          severity: 'medium',
          title: 'Bucket allows public access',
          description: 'Block Public Access is off.',
          resource: 'arn:aws:s3:::logs',
          fingerprint: 'arn:aws:s3:::logs',
          controls: ['CIS-AWS-2.1.4'],
        },
      ],
    },
  });
  return { secret: secret.newFindings[0], cloud: cloud.newFindings[0] };
}

describe('GET /security-audit/findings (merged with scanner findings)', () => {
  it('returns both kinds with a category, newest first, and keeps dependency fields unchanged', async () => {
    seedDependency(1000);
    seedScan(2000);
    const app = makeApp({ store });
    const res = await request(app).get('/api/projects/p1/security-audit/findings').expect(200);
    expect(res.body.findings.map((f: { category: string }) => f.category)).toEqual([
      'cloud',
      'secret',
      'dependency',
    ]);
    const dep = res.body.findings[2];
    expect(Object.keys(dep).sort()).toEqual(
      [
        'advisory_id',
        'advisory_url',
        'category',
        'ecosystem',
        'first_seen_at',
        'fixed_version',
        'id',
        'last_seen_at',
        'manifest_path',
        'package_name',
        'package_version',
        'project_id',
        'scan_ref',
        'severity',
        'status',
        'summary',
      ].sort(),
    );
    const secret = res.body.findings[1];
    expect(secret).toMatchObject({ scanner: 'gitleaks', snippet: 'ghp_****', status: 'open' });
    expect(secret).not.toHaveProperty('last_scan_id');
    // openCounts keeps its dependency-only meaning; countsByCategory has all.
    expect(res.body.openCounts).toEqual({ critical: 0, high: 1, medium: 0, low: 0, unknown: 0 });
    expect(res.body.countsByCategory.dependency.high).toBe(1);
    expect(res.body.countsByCategory.secret.critical).toBe(1);
    expect(res.body.countsByCategory.cloud.medium).toBe(1);
    expect(res.body.countsByCategory.code.critical).toBe(0);
  });

  it('filters by category and status', async () => {
    seedDependency(1000);
    const { secret } = seedScan(2000);
    scanStore.dismissFinding({ projectId: 'p1', id: secret.id });
    const app = makeApp({ store });
    const dep = await request(app)
      .get('/api/projects/p1/security-audit/findings?category=dependency')
      .expect(200);
    expect(dep.body.findings.map((f: { category: string }) => f.category)).toEqual(['dependency']);
    const cloud = await request(app)
      .get('/api/projects/p1/security-audit/findings?category=cloud')
      .expect(200);
    expect(cloud.body.findings).toHaveLength(1);
    expect(cloud.body.findings[0].resource).toBe('arn:aws:s3:::logs');
    const dismissed = await request(app)
      .get('/api/projects/p1/security-audit/findings?status=dismissed')
      .expect(200);
    expect(dismissed.body.findings.map((f: { id: string }) => f.id)).toEqual([secret.id]);
    await request(app).get('/api/projects/p1/security-audit/findings?category=sast').expect(400);
  });
});

describe('GET /security-audit/findings of a project without the self-running option', () => {
  it('answers exactly what the scanner tables say, for every filter', async () => {
    const run = (at: number, category: 'code' | 'secret', rules: string[]) =>
      scanStore.recordRun({
        ...{ projectId: 'p1', scanner: `s-${category}`, category, startedAt: at, finishedAt: at },
        result: {
          findings: rules.map((ruleId) => ({
            ...{ ruleId, severity: 'high' as const, title: ruleId, description: 'd' },
            ...{ fingerprint: ruleId, controls: [] },
          })),
        },
      });
    run(1000, 'code', ['gone', 'stays', 'refused']);
    run(1500, 'secret', ['key']);
    run(2000, 'code', ['stays', 'refused']);
    const idOf = (rule: string) => scanStore.listFindings('p1').find((f) => f.rule_id === rule)!.id;
    scanStore.dismissFinding({ projectId: 'p1', id: idOf('refused'), reason: 'r', now: 2500 });
    const row = (rule: string, category: string, status: string, seen: [number, number]) => ({
      ...{ id: idOf(rule), project_id: 'p1', category, scanner: `s-${category}`, rule_id: rule },
      ...{ severity: 'high', title: rule, description: 'd', file_path: null, line: null },
      ...{ resource: null, fingerprint: rule, controls: [], snippet: null, status },
      ...{ dismiss_reason: null, dismissed_by: null, dismissed_at: null, triage: null },
      ...{ first_seen_at: seen[0], last_seen_at: seen[1] },
    });
    const open = [
      row('stays', 'code', 'open', [1000, 2000]),
      row('key', 'secret', 'open', [1500, 1500]),
    ];
    const fixed = [row('gone', 'code', 'fixed', [1000, 1000])];
    const dismissed = [
      {
        ...row('refused', 'code', 'dismissed', [1000, 2000]),
        ...{ dismiss_reason: 'r', dismissed_at: 2500 },
      },
    ];
    const none = { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 };
    const one = { ...none, high: 1 };
    const counts = {
      openCounts: none,
      countsByCategory: { dependency: none, secret: one, code: one, iac: none, cloud: none },
    };
    const get = async (query: string) =>
      (
        await request(makeApp({ store, scanStore }))
          .get(`/api/projects/p1/security-audit/findings${query}`)
          .expect(200)
      ).text;
    const newestFirst = [...open, ...fixed, ...dismissed].sort(
      (a, b) => b.last_seen_at - a.last_seen_at || a.id.localeCompare(b.id),
    );
    expect(await get('?status=open')).toBe(JSON.stringify({ findings: open, ...counts }));
    expect(await get('?status=fixed')).toBe(JSON.stringify({ findings: fixed, ...counts }));
    expect(await get('?status=dismissed')).toBe(JSON.stringify({ findings: dismissed, ...counts }));
    expect(await get('?category=code&status=open')).toBe(
      JSON.stringify({ findings: open.slice(0, 1), ...counts }),
    );
    expect(await get('')).toBe(JSON.stringify({ findings: newestFirst, ...counts }));
  });
});

describe('POST /security-audit/findings/:id/dismiss (scanner findings)', () => {
  it('dismisses a scanner finding and records the reason', async () => {
    const { secret } = seedScan();
    const app = makeApp({ store });
    const res = await request(app)
      .post(`/api/projects/p1/security-audit/findings/${secret.id}/dismiss`)
      .send({ reason: 'rotated and revoked' })
      .expect(200);
    expect(res.body).toMatchObject({
      id: secret.id,
      category: 'secret',
      status: 'dismissed',
      dismiss_reason: 'rotated and revoked',
      dismissed_by: 'u1',
    });
    expect(res.body).not.toHaveProperty('last_scan_id');
    // A scanner dismissal never writes a dependency suppression.
    expect(store.listSuppressions('p1')).toHaveLength(0);
  });

  it('still dismisses dependency findings with category dependency', async () => {
    const s = seedDependency();
    seedScan();
    const app = makeApp({ store });
    const res = await request(app)
      .post(`/api/projects/p1/security-audit/findings/${s.newFindings[0].id}/dismiss`)
      .send({ reason: 'dev only' })
      .expect(200);
    expect(res.body).toMatchObject({ category: 'dependency', status: 'dismissed' });
    expect(store.listSuppressions('p1')[0].reason).toBe('dev only');
  });

  it('requires the Admin role for scanner findings too', async () => {
    const { secret } = seedScan();
    const app = makeApp({ store, role: 'User' });
    await request(app)
      .post(`/api/projects/p1/security-audit/findings/${secret.id}/dismiss`)
      .send({})
      .expect(403);
    expect(scanStore.getFinding('p1', secret.id)?.status).toBe('open');
  });
});

describe('full scans: POST /security-audit/scan with categories, GET /security-audit/runs', () => {
  beforeEach(() => __resetSecurityScanLocks());

  const depResult = {
    ref: 'main',
    dryRun: false,
    scannedManifests: [],
    presentManifests: [],
    failedManifests: [],
    truncated: false,
    dependencyCount: 1,
    vulnerableFindings: 0,
    summary: { newFindings: [], reopenedFindings: [], updated: 0, fixed: 0, suppressed: 0 },
    cardId: null,
    autoPr: null,
  };

  function fullScanApp(scanners: Scanner[], over: Parameters<typeof makeApp>[0] = {}) {
    const cleanup = vi.fn().mockResolvedValue(undefined);
    const app = makeApp({
      store,
      runScan: vi.fn().mockResolvedValue(depResult),
      runAllDeps: {
        scanners,
        exportRepo: async () => ({ dir: '/tmp/x', commit: 'abc123', cleanup }),
        defaultBranch: async () => 'main',
        branchTip: async () => 'abc123',
        isHosted: () => true,
        cardGenerator: vi.fn().mockReturnValue({ card: null, created: false }),
        log: () => {},
      },
      checkTools: async () => [
        { engine: 'gitleaks', categories: ['secret'], available: true, version: '8', reason: null },
      ],
      ...over,
    });
    return { app, cleanup };
  }

  it('starts a background scan with 202 and records a run per scanner', async () => {
    const broadcast = vi.fn();
    const secret: Scanner = {
      category: 'secret',
      scanner: 'gitleaks',
      run: async () => ({ findings: [], toolVersion: '8.28.0' }),
    };
    const { app, cleanup } = fullScanApp([secret], { broadcast });
    const res = await request(app)
      .post('/api/projects/p1/security-audit/scan')
      .send({ categories: ['secret', 'dependency'] })
      .expect(202);
    expect(res.body).toMatchObject({ categories: ['dependency', 'secret'] });
    expect(typeof res.body.runGroupId).toBe('string');
    await whenSecurityScanIdle('p1');
    expect(cleanup).toHaveBeenCalledOnce();
    expect(broadcast).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'security_scan_update',
        state: 'finished',
        runGroupId: res.body.runGroupId,
      }),
    );

    const runs = await request(app).get('/api/projects/p1/security-audit/runs').expect(200);
    expect(runs.body.inProgress).toBeNull();
    expect(runs.body.categories.secret).toMatchObject({ enabled: true });
    expect(runs.body.categories.secret.latest[0]).toMatchObject({
      scanner: 'gitleaks',
      status: 'succeeded',
      ref: 'abc123',
      tool_version: '8.28.0',
      error: null,
      unavailable_reason: null,
      not_evaluated: [],
    });
    expect(runs.body.categories.secret.latest[0].duration_ms).toBeGreaterThanOrEqual(0);
    expect(runs.body.categories.dependency.latest[0]).toMatchObject({
      scanner: 'osv',
      status: 'succeeded',
    });
    expect(runs.body.categories.cloud).toEqual({ enabled: false, latest: [] });
    expect(runs.body.tools[0]).toMatchObject({ engine: 'gitleaks', available: true });
  });

  describe('fixing by category', () => {
    const devProject = {
      id: 'p1',
      name: 'P1',
      gitHost: 'agenthub',
      agents: [{ id: 'dev', name: 'Dev', role: 'dev' }],
    } as unknown as Project;
    const codeScanner: Scanner = {
      category: 'code',
      scanner: 'opengrep',
      run: async () => ({
        findings: [
          {
            ruleId: 'sql-injection',
            severity: 'medium',
            title: 'SQL injection',
            description: 'd',
            filePath: 'a.ts',
            line: 1,
            fingerprint: 'fp-code',
            controls: [],
          },
        ],
      }),
    };
    const batchDispatch = () =>
      vi.fn((_deps: unknown, args: { category: string; findings: unknown[] }) => ({
        sessionId: `sess-${args.category}`,
        agentId: 'dev',
        findingCount: args.findings.length,
        omittedCount: 0,
        reused: false,
        cardId: 'card-1',
        session: { id: `sess-${args.category}` },
      }));

    it('Autofix with categories fixes what the scan found, not only dependencies', async () => {
      const batch = batchDispatch();
      const { dispatchFixSession } = fakeDispatch();
      const { app } = fullScanApp([codeScanner], {
        findProject: () => devProject,
        dispatchFixSession,
        dispatchScanBatchSession: batch as unknown as RouteOpts['dispatchScanBatchSession'],
      });
      await request(app)
        .post('/api/projects/p1/security-audit/scan')
        .send({ categories: ['code'], autoPr: true })
        .expect(202);
      await vi.waitFor(() => expect(batch).toHaveBeenCalledOnce());
      expect(batch.mock.calls[0]![1]).toMatchObject({
        category: 'code',
        findings: [{ rule_id: 'sql-injection' }],
        ownerUserId: 'u1',
      });
      expect(dispatchFixSession).not.toHaveBeenCalled();

      const res = await request(app)
        .post('/api/projects/p1/security-audit/fix')
        .send({ categories: ['code', 'secret'] })
        .expect(201);
      expect(res.body.sessions).toEqual([
        {
          category: 'code',
          sessionId: 'sess-code',
          agentId: 'dev',
          findingCount: 1,
          omittedCount: 0,
          reused: false,
          cardId: 'card-1',
        },
      ]);
      expect(res.body.skipped).toEqual([]);
    });

    describe('with findings left open by an earlier scan', () => {
      const ok = codeScanner.run;
      function seed() {
        store.recordScanResults({
          projectId: 'p1',
          scannedManifests: ['package-lock.json'],
          findings: [
            {
              dependency: {
                ecosystem: 'npm',
                name: 'lodash',
                version: '4.17.11',
                manifestPath: 'package-lock.json',
              },
              advisory: {
                id: 'GHSA-a',
                summary: 's',
                severity: 'high',
                aliases: [],
                fixedVersion: '4.17.21',
                url: '',
              },
            },
          ],
          ref: 'main',
          now: 1000,
        });
        scanStore.recordRun({
          projectId: 'p1',
          scanner: 'opengrep',
          category: 'code',
          ref: 'old',
          startedAt: 1,
          finishedAt: 2,
          result: {
            findings: [
              {
                ruleId: 'ssrf',
                severity: 'critical',
                title: 'SSRF',
                description: 'd',
                filePath: 'old.ts',
                line: 1,
                fingerprint: 'fp-old',
                controls: [],
              },
            ],
          },
        });
      }

      /** Autofix dependencies and code, then report what was dispatched. */
      async function autofix(
        run: Scanner['run'],
        runScan: unknown,
        runAll: Partial<NonNullable<RouteOpts['runAllDeps']>> = {},
      ) {
        seed();
        const batch = batchDispatch();
        const { dispatchFixSession } = fakeDispatch();
        const cleanup = vi.fn().mockResolvedValue(undefined);
        const { app } = fullScanApp([], {
          findProject: () => devProject,
          dispatchFixSession,
          dispatchScanBatchSession: batch as unknown as RouteOpts['dispatchScanBatchSession'],
          runScan: runScan as RouteOpts['runScan'],
          runAllDeps: {
            scanners: [{ ...codeScanner, run }],
            exportRepo: async () => ({ dir: '/tmp/x', commit: 'abc123', cleanup }),
            defaultBranch: async () => 'main',
            branchTip: async () => 'abc123',
            isHosted: () => true,
            cardGenerator: vi.fn().mockReturnValue({ card: null, created: false }),
            log: () => {},
            ...runAll,
          },
        });
        await request(app)
          .post('/api/projects/p1/security-audit/scan')
          .send({ categories: ['dependency', 'code'], autoPr: true })
          .expect(202);
        await whenSecurityScanIdle('p1');
        await new Promise((resolve) => setImmediate(resolve));
        // The earlier findings are still open, so only the gate can hold them back.
        expect(store.listFindings('p1', { status: 'open' })).toHaveLength(1);
        return {
          dependencyCalls: vi.mocked(dispatchFixSession!).mock.calls.length,
          codeRules: batch.mock.calls.map((c) =>
            (c[1].findings as Array<{ rule_id: string }>).map((f) => f.rule_id),
          ),
          openCode: scanStore.listFindings('p1', { status: 'open', category: 'code' }).length,
        };
      }
      const depOk = () => vi.fn().mockResolvedValue(depResult);

      it('fixes both categories when both scans succeed', async () => {
        expect(await autofix(ok, depOk())).toMatchObject({
          dependencyCalls: 1,
          codeRules: [['sql-injection']],
        });
      });

      it('leaves dependencies alone after a dry run', async () => {
        const dry = vi.fn().mockResolvedValue({ ...depResult, dryRun: true });
        expect(await autofix(ok, dry)).toMatchObject({
          dependencyCalls: 0,
          codeRules: [['sql-injection']],
        });
      });

      it('leaves dependencies alone when their scan fails', async () => {
        const failed = vi.fn().mockRejectedValue(new Error('OSV down'));
        expect(await autofix(ok, failed)).toMatchObject({
          dependencyCalls: 0,
          codeRules: [['sql-injection']],
        });
      });

      it.each<[string, Scanner['run']]>([
        [
          'fails',
          async () => {
            throw new Error('timed out');
          },
        ],
        ['is unavailable', async () => ({ findings: [], unavailable: 'not installed' })],
      ])('starts no code fix when the scanner %s', async (_name, run) => {
        expect(await autofix(run, depOk())).toEqual({
          dependencyCalls: 1,
          codeRules: [],
          openCode: 1,
        });
      });

      it('starts no code fix when a push overtakes the scan', async () => {
        const out = await autofix(ok, depOk(), { branchTip: async () => 'def456' });
        expect(out).toMatchObject({ codeRules: [], openCode: 1 });
      });

      it('leaves out findings a successful run could not confirm', async () => {
        const partial: Scanner['run'] = async (ctx) => ({
          ...(await ok(ctx)),
          incompletePaths: ['old.ts'],
        });
        expect(await autofix(partial, depOk())).toMatchObject({
          codeRules: [['sql-injection']],
          openCode: 2,
        });
      });
    });

    it('a categories scan without autoPr starts no fix session', async () => {
      const batch = batchDispatch();
      const { app } = fullScanApp([codeScanner], {
        findProject: () => devProject,
        dispatchScanBatchSession: batch as unknown as RouteOpts['dispatchScanBatchSession'],
      });
      await request(app)
        .post('/api/projects/p1/security-audit/scan')
        .send({ categories: ['code'] })
        .expect(202);
      await whenSecurityScanIdle('p1');
      await new Promise((resolve) => setImmediate(resolve));
      expect(scanStore.listFindings('p1', { status: 'open' })).toHaveLength(1);
      expect(batch).not.toHaveBeenCalled();
    });

    it('refuses Autofix up front when no agent can run the fix', async () => {
      const { app } = fullScanApp([codeScanner]);
      await request(app)
        .post('/api/projects/p1/security-audit/scan')
        .send({ categories: ['code'], autoPr: true })
        .expect(409);
      expect(securityScanInProgress('p1')).toBeNull();
    });

    it('rejects cloud as a category to fix', async () => {
      const { app } = fullScanApp([]);
      await request(app)
        .post('/api/projects/p1/security-audit/fix')
        .send({ categories: ['cloud'] })
        .expect(400);
    });
  });

  it('answers 409 while a scan runs, for full and dependency-only requests alike', async () => {
    let release!: () => void;
    const slow: Scanner = {
      category: 'code',
      scanner: 'opengrep',
      run: () => new Promise((resolve) => (release = () => resolve({ findings: [] }))),
    };
    const { app } = fullScanApp([slow]);
    const first = await request(app)
      .post('/api/projects/p1/security-audit/scan')
      .send({ categories: ['code'] })
      .expect(202);
    const again = await request(app)
      .post('/api/projects/p1/security-audit/scan')
      .send({ categories: ['secret'] })
      .expect(409);
    expect(again.body.inProgress).toMatchObject({
      runGroupId: first.body.runGroupId,
      trigger: 'manual',
      categories: ['code'],
    });
    await request(app).post('/api/projects/p1/security-audit/scan').send({}).expect(409);

    const runs = await request(app).get('/api/projects/p1/security-audit/runs').expect(200);
    expect(runs.body.inProgress).toMatchObject({ runGroupId: first.body.runGroupId });

    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    release();
    await whenSecurityScanIdle('p1');
    expect(securityScanInProgress('p1')).toBeNull();
  });

  it('reports a failed and an unavailable scanner on the runs API', async () => {
    const failing: Scanner = {
      category: 'code',
      scanner: 'opengrep',
      run: async () => {
        throw new Error('opengrep timed out after 600000 ms');
      },
    };
    const missing: Scanner = {
      category: 'iac',
      scanner: 'trivy',
      run: async () => ({ findings: [], unavailable: 'trivy not installed' }),
    };
    const { app } = fullScanApp([failing, missing]);
    await request(app)
      .post('/api/projects/p1/security-audit/scan')
      .send({ categories: ['code', 'iac'] })
      .expect(202);
    await whenSecurityScanIdle('p1');
    const runs = await request(app).get('/api/projects/p1/security-audit/runs').expect(200);
    expect(runs.body.categories.code.latest[0]).toMatchObject({
      status: 'failed',
      error: 'opengrep timed out after 600000 ms',
      unavailable_reason: null,
    });
    expect(runs.body.categories.iac.latest[0]).toMatchObject({
      status: 'unavailable',
      error: null,
      unavailable_reason: 'trivy not installed',
    });
  });

  it('records the dependency-only scan as a run', async () => {
    const { app } = fullScanApp([]);
    await request(app).post('/api/projects/p1/security-audit/scan').send({}).expect(200);
    expect(securityScanInProgress('p1')).toBeNull();
    const runs = await request(app).get('/api/projects/p1/security-audit/runs').expect(200);
    expect(runs.body.categories.dependency.latest[0]).toMatchObject({ status: 'succeeded' });
  });

  it('rejects ref with categories, unknown categories, and repo scans of unhosted projects', async () => {
    const { app } = fullScanApp([]);
    await request(app)
      .post('/api/projects/p1/security-audit/scan')
      .send({ categories: ['secret'], ref: 'feature' })
      .expect(400);
    await request(app)
      .post('/api/projects/p1/security-audit/scan')
      .send({ categories: ['bogus'] })
      .expect(400);
    await request(app)
      .post('/api/projects/p1/security-audit/scan')
      .send({ categories: [] })
      .expect(400);
    const { app: github } = fullScanApp([], { gitHost: 'github' });
    await request(github)
      .post('/api/projects/p1/security-audit/scan')
      .send({ categories: ['secret'] })
      .expect(409);
  });

  it('requires the Admin role to start a full scan', async () => {
    const { app } = fullScanApp([], { role: 'User' });
    await request(app)
      .post('/api/projects/p1/security-audit/scan')
      .send({ categories: ['secret'] })
      .expect(403);
  });

  it('404s the runs API for an unknown project', async () => {
    const { app } = fullScanApp([]);
    await request(app).get('/api/projects/nope/security-audit/runs').expect(404);
  });
});

describe('POST /security-audit/findings/:id/fix (scanner findings)', () => {
  function fakeScanDispatch(opts: { noAgent?: boolean } = {}) {
    const calls: Array<{ finding: { id: string; category: string }; ownerUserId: unknown }> = [];
    const dispatchScanFixSession = vi.fn(
      (
        _deps: unknown,
        args: { finding: { id: string; category: string }; ownerUserId?: unknown },
      ) => {
        calls.push({ finding: args.finding, ownerUserId: args.ownerUserId ?? null });
        if (opts.noAgent) return null;
        return {
          sessionId: 'scan-sess',
          agentId: 'dev-1',
          findingCount: 1,
          reused: false,
          session: { id: 'scan-sess' },
          cardId: 'card-9',
        };
      },
    ) as unknown as RouteOpts['dispatchScanFixSession'];
    return { dispatchScanFixSession, calls };
  }

  it('starts a session for a secret finding and returns sessionId and cardId', async () => {
    const { secret } = seedScan();
    const { dispatchScanFixSession, calls } = fakeScanDispatch();
    const { dispatchFixSession, calls: depCalls } = fakeDispatch();
    const app = makeApp({ store, dispatchScanFixSession, dispatchFixSession });
    const res = await request(app)
      .post(`/api/projects/p1/security-audit/findings/${secret.id}/fix`)
      .send()
      .expect(201);
    expect(res.body).toMatchObject({
      sessionId: 'scan-sess',
      agentId: 'dev-1',
      findingCount: 1,
      reused: false,
      cardId: 'card-9',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].finding.id).toBe(secret.id);
    expect(calls[0].ownerUserId).toBe('u1');
    expect(depCalls).toHaveLength(0);
  });

  it('refuses a cloud finding with 409 and AWS guidance, starting no session', async () => {
    const { cloud } = seedScan();
    const { dispatchScanFixSession, calls } = fakeScanDispatch();
    const app = makeApp({ store, dispatchScanFixSession });
    const res = await request(app)
      .post(`/api/projects/p1/security-audit/findings/${cloud.id}/fix`)
      .send()
      .expect(409);
    expect(res.body.error).toMatch(/fixed in AWS/);
    expect(res.body.guidance).toContain('arn:aws:s3:::logs');
    expect(res.body.guidance).toContain('Block Public Access is off.');
    expect(calls).toHaveLength(0);
  });

  it('409s a dismissed scanner finding', async () => {
    const { secret } = seedScan();
    scanStore.dismissFinding({ projectId: 'p1', id: secret.id, reason: 'test', dismissedBy: 'u1' });
    const { dispatchScanFixSession, calls } = fakeScanDispatch();
    const app = makeApp({ store, dispatchScanFixSession });
    const res = await request(app)
      .post(`/api/projects/p1/security-audit/findings/${secret.id}/fix`)
      .send()
      .expect(409);
    expect(res.body.error).toMatch(/dismissed/);
    expect(calls).toHaveLength(0);
  });

  it('409s when no agent is eligible', async () => {
    const { secret } = seedScan();
    const { dispatchScanFixSession } = fakeScanDispatch({ noAgent: true });
    const app = makeApp({ store, dispatchScanFixSession });
    await request(app)
      .post(`/api/projects/p1/security-audit/findings/${secret.id}/fix`)
      .send()
      .expect(409);
  });

  it('409s a scanner finding on a project that is not Hub-hosted', async () => {
    const { secret } = seedScan();
    const { dispatchScanFixSession, calls } = fakeScanDispatch();
    const app = makeApp({ store, dispatchScanFixSession, gitHost: 'github' });
    await request(app)
      .post(`/api/projects/p1/security-audit/findings/${secret.id}/fix`)
      .send()
      .expect(409);
    expect(calls).toHaveLength(0);
  });

  it('409s a workflow project without starting a session', async () => {
    const { secret } = seedScan();
    const { dispatchScanFixSession, calls } = fakeScanDispatch();
    const project = {
      id: 'p1',
      name: 'P1',
      gitHost: 'agenthub',
      mode: 'workflow',
    } as unknown as Project;
    const app = makeApp({
      store,
      dispatchScanFixSession,
      findProject: (id) => (id === 'p1' ? project : null),
    });
    const res = await request(app)
      .post(`/api/projects/p1/security-audit/findings/${secret.id}/fix`)
      .send()
      .expect(409);
    expect(res.body.error).toMatch(/Workflow projects/);
    expect(calls).toHaveLength(0);
  });

  it('requires Admin', async () => {
    const { secret } = seedScan();
    const app = makeApp({
      store,
      dispatchScanFixSession: fakeScanDispatch().dispatchScanFixSession,
      role: 'User',
    });
    await request(app)
      .post(`/api/projects/p1/security-audit/findings/${secret.id}/fix`)
      .send()
      .expect(403);
  });
});
