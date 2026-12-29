/**
 * What the preview browser recorded is stored with the case's result when the
 * verdict is posted. The browser is a fake CDP session; the recorder, routes
 * and database are real.
 */
import './test/setup.js';
import express from 'express';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import supertest from 'supertest';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __registerBrowserSessionForTests,
  __resetBrowserRegistryForTests,
  type BrowserSession,
} from './browser.js';
import { __resetCloudCaptureForTests, startCloudCapture } from './browser-devtools.js';
import { getDb, getStmts, initDb } from './db.js';
import { createQaEnvironmentStore } from './finalize/qa-environment-store.js';
import { parseQaCaseEvidence } from './qa-case-evidence.js';
import { createQaEnvironment } from './qa-environments.js';
import { addQaCase, approveQaPlan, markQaRunRunning, startQaRun } from './qa-status.js';
import createQaRunRoutes from './routes/qa-runs.js';
import { __setSecretCryptoKeyFilePathForTests } from './secret-crypto.js';
import type { Project, QaVerdict, RouteDeps } from './types.js';

const holder = vi.hoisted(() => ({ gone: false }));
vi.mock('./finalize/qa-environment-setup.js', () => ({
  finalizeQaEnvironments: () => {
    const store = createQaEnvironmentStore(getDb());
    return {
      get: store.get,
      logs: () => [],
      upstream: (id: string) => (holder.gone ? null : (store.get(id)?.upstream ?? null)),
    };
  },
}));

const ENV = 'env-1';
const APP = 'http://10.0.0.4:32111';
const project = { id: 'proj', name: 'Proj', cwd: '/tmp', agents: [] } as unknown as Project;

let request: ReturnType<typeof supertest>;
let emit: (method: string, params: unknown) => void;
let planId: string;
let runId: string;
let cases: string[];

beforeAll(() => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ah-qa-evidence-'));
  __setSecretCryptoKeyFilePathForTests(path.join(dir, 'key'));
  initDb(dir);
  const app = express();
  app.use(express.json());
  app.use(
    createQaRunRoutes({
      stmts: getStmts(),
      findProject: () => project,
      broadcast: vi.fn(),
    } as unknown as RouteDeps),
  );
  request = supertest(app);
});

beforeEach(async () => {
  holder.gone = false;
  __resetCloudCaptureForTests();
  __resetBrowserRegistryForTests();
  getDb().exec(
    `DELETE FROM qa_plans; DELETE FROM qa_environments; DELETE FROM finalize_qa_environments;
     DELETE FROM sessions`,
  );
  const s = getStmts();
  const store = createQaEnvironmentStore(getDb());
  store.insert({
    id: ENV,
    runId: 'frun',
    sessionId: null,
    projectId: 'proj',
    orgId: 'org',
    headSha: 'a'.repeat(40),
    attempt: 1,
    source: 'preview',
    runnerKind: 'remote',
    runnerRef: 'ref',
    waitingReason: null,
    createdAt: Date.now(),
    deadlineAt: Date.now() + 3_600_000,
  });
  store.markReady(ENV, { host: '10.0.0.4', port: 32111 }, Date.now());

  planId = 'plan-1';
  s.insertQaPlan.run(planId, 'proj', 'Plan', '', '', null, null, null, 0, 5, null);
  cases = ['One', 'Two', 'Three'].map((title) => addQaCase(planId, { title }).id);
  approveQaPlan(planId);
  runId = startQaRun(planId).run.id;
  s.createSession.run('qa-sess', 'proj-qa', 'QA', 'claude-code', 'sonnet', 0, 0, 1);
  s.setQaRunSession.run('qa-sess', runId);
  s.setQaRunFinalizeEnvironment.run(ENV, 'a'.repeat(40), runId);
  markQaRunRunning(runId);

  const handlers = new Map<string, Set<(p: unknown) => void>>();
  emit = (method, params) => handlers.get(method)?.forEach((h) => h(params));
  const session = {
    id: 'preview:qa-sess',
    page: { url: () => `${APP}/`, isClosed: () => false, on: () => {}, off: () => {} },
    context: {
      newCDPSession: async () => ({
        on: (m: string, h: (p: unknown) => void) =>
          handlers.set(m, (handlers.get(m) ?? new Set()).add(h)),
        off: (m: string, h: (p: unknown) => void) => handlers.get(m)?.delete(h),
        send: async () => ({}),
        detach: async () => {},
      }),
    },
    createdAt: Date.now(),
    timeoutMs: 1000,
    close: async () => {},
  } as unknown as BrowserSession;
  __registerBrowserSessionForTests(session);
  await startCloudCapture(session);
  emit('Runtime.executionContextCreated', { context: { id: 1, origin: APP } });
  emit('Runtime.executionContextCreated', { context: { id: 2, origin: 'https://ads.example' } });
});

const logError = (text: string, contextId = 1) =>
  emit('Runtime.consoleAPICalled', {
    type: 'error',
    args: [{ type: 'string', value: text }],
    executionContextId: contextId,
    timestamp: Date.now(),
  });

let nextRequest = 0;
function start(url: string): string {
  const requestId = `r${nextRequest++}`;
  emit('Network.requestWillBeSent', {
    requestId,
    loaderId: 'L',
    documentURL: `${APP}/`,
    request: { url, method: 'POST', headers: {} },
    timestamp: 1,
    wallTime: Date.now() / 1000,
    type: 'Fetch',
    initiator: { type: 'script' },
  });
  return requestId;
}
function finish(requestId: string, url: string, status: number) {
  if (status === 0) {
    emit('Network.loadingFailed', { requestId, timestamp: 2, errorText: 'net::ERR_FAILED' });
    return;
  }
  emit('Network.responseReceived', {
    requestId,
    type: 'Fetch',
    timestamp: 2,
    response: { url, status, statusText: 'Oops', headers: {}, mimeType: 'text/plain' },
  });
  emit('Network.loadingFinished', { requestId, timestamp: 3, encodedDataLength: 1 });
}

const load = (url: string, status: number) => finish(start(url), url, status);

async function post(index: number, verdict: QaVerdict) {
  await request
    .post(`/api/projects/proj/qa/plans/${planId}/runs/${runId}/results`)
    .send({ caseId: cases[index], verdict, actual: 'Seen.' })
    .expect(200);
}
const stored = (index: number) =>
  getStmts()
    .listQaResultsByRun.all(runId)
    .find((r) => r.case_id === cases[index])!;
const evidence = (index: number) => parseQaCaseEvidence(stored(index).evidence);

describe('evidence of a QA case', () => {
  it('holds only what happened since the previous case was judged', async () => {
    logError('from case one');
    await post(0, 'pass');
    logError('boom');
    logError('boom');
    load(`${APP}/api/cards?token=s3cret`, 500);
    load(`${APP}/api/ok`, 200);
    load(`${APP}/api/gone`, 0);
    await post(1, 'fail');
    await post(2, 'needs_change');

    expect(evidence(0)?.consoleErrors).toEqual(['from case one']);
    const two = evidence(1)!;
    expect(two.consoleErrors).toEqual(['boom (2 times)']);
    expect(two.failedRequests).toEqual([
      expect.stringMatching(/^POST \/api\/cards\?token=\S*masked\S* -> 500 Oops$/),
      'POST /api/gone -> net::ERR_FAILED',
    ]);
    expect(stored(1).evidence).not.toContain('s3cret');
    expect(evidence(2)).toEqual({ consoleErrors: [], failedRequests: [] });
  });

  it('counts a request for the case it failed in, not the one it started in', async () => {
    const slow = start(`${APP}/api/slow`);
    const slower = start(`${APP}/api/slower`);
    await post(0, 'fail');
    finish(slow, `${APP}/api/slow`, 500);
    await post(1, 'fail');
    // Two verdicts later, and with no new record in between.
    finish(slower, `${APP}/api/slower`, 0);
    await post(2, 'fail');
    expect(evidence(0)?.failedRequests).toEqual([]);
    expect(evidence(1)?.failedRequests).toEqual(['POST /api/slow -> 500 Oops']);
    expect(evidence(2)?.failedRequests).toEqual(['POST /api/slower -> net::ERR_FAILED']);
  });

  it('adds to what a case has however often and in whatever order cases are judged', async () => {
    logError('first');
    load(`${APP}/api/one`, 500);
    await post(0, 'pass');
    await post(0, 'fail');
    await post(1, 'fail');
    logError('second');
    load(`${APP}/api/two`, 500);
    for (const verdict of ['needs_change', 'fail', 'fail'] as const) {
      await post(0, verdict);
      expect(evidence(0)).toEqual({
        consoleErrors: ['first', 'second'],
        failedRequests: ['POST /api/one -> 500 Oops', 'POST /api/two -> 500 Oops'],
      });
    }
    expect(evidence(1)).toEqual({ consoleErrors: [], failedRequests: [] });
  });

  it('leaves out other sites and test passwords, and is bounded', async () => {
    createQaEnvironment('proj', {
      name: 'Finalize',
      purpose: 'finalize',
      accounts: [{ label: 'Admin', username: 'admin', password: 'hunter2-long' }],
    });
    logError('tracker', 2);
    logError('login failed for hunter2-long');
    logError('x'.repeat(5000));
    for (let i = 0; i < 30; i++) logError(`error ${i}`);
    await post(0, 'fail');
    const { consoleErrors } = evidence(0)!;
    expect(consoleErrors.join()).not.toContain('tracker');
    expect(consoleErrors[0]).toBe('login failed for ***');
    expect(consoleErrors[1]!.length).toBeLessThan(500);
    expect(consoleErrors).toHaveLength(11);
    expect(consoleErrors.at(-1)).toBe('(22 more not shown)');
  });

  it('never costs the verdict', async () => {
    holder.gone = true;
    await post(0, 'fail');
    __resetBrowserRegistryForTests();
    holder.gone = false;
    await post(1, 'fail');
    expect([stored(0).verdict, stored(1).verdict]).toEqual(['fail', 'fail']);
    expect([evidence(0), evidence(1)]).toEqual([null, null]);
  });
});
