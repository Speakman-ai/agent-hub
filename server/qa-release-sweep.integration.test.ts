/**
 * Release sweep end to end, with the real run launcher, seed, results route,
 * finding cards, and summary. Only two boundaries are mocked: the deploy
 * trigger (a `deployment_update` broadcast fed to the observer) and the QA
 * agent's execution (`handleChat`). The fake agent reads the case ids from
 * the seed the real launcher sent, "uploads" a screenshot as a session
 * artifact, and posts verdicts through the QA results route, as `qa.sh`
 * does. No CLI or browser runs.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { randomUUID } from 'crypto';
import express, { type Express } from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getDb, getStmts, initDb } from './db.js';
import { getOrCreateBoard } from './routes/board.js';
import createQaRoutes from './routes/qa.js';
import {
  __testResetReleaseSweeps,
  initReleaseSweeps,
  listReleaseSweeps,
  observeBroadcastForReleaseSweep,
  updateReleaseSweepSettings,
} from './qa-release-sweep.js';
import { QA_FINDING_LABEL } from './qa-findings.js';
import type { Agent, KanbanCardRow, Project, RouteDeps } from './types.js';

const PROJECT = 'qa-sweep-e2e';
const root = mkdtempSync(path.join(tmpdir(), 'ah-qa-sweep-e2e-cwd-'));
const project: Project = {
  id: PROJECT,
  name: 'QA Sweep E2E',
  cwd: root,
  ahw: `${root}-ahw`,
  agents: [
    { id: 'e2e-qa', name: 'QA', role: 'qa' } as Agent,
    { id: 'e2e-dev', name: 'Dev', role: 'dev', engine: 'claude-code' } as Agent,
  ],
};

const FEATURES_YAML = `version: 1
features:
  - id: kanban-board
    name: Kanban board
    route: /board
    steps: [Open the board]
    proof: [Columns render]
  - id: settings
    name: Settings
    route: /settings
    steps: [Open settings]
    proof: [Settings page loads]
`;

const VERDICTS: Record<string, 'pass' | 'fail'> = { 'Kanban board': 'pass', Settings: 'fail' };

const broadcast = vi.fn();
const seeds: Array<{ sessionId: string; content: string }> = [];
let app: Express;
let agentWork: Promise<void> = Promise.resolve();
/** When set, the agent finishes the whole run before accepting the seed. */
let agentFinishesBeforeLaunchSettles = false;

/** The QA agent: reads the seed, screenshots each case, posts its verdict. */
async function fakeQaAgent(sessionId: string, seed: string): Promise<void> {
  const run = getStmts().getQaRunBySession.get(sessionId)!;
  const cases = [...seed.matchAll(/#### \d+\. (.+)\n\n- \*\*Case id:\*\* `([^`]+)`/g)];
  for (const [, title, caseId] of cases) {
    const artifactId = randomUUID();
    getDb()
      .prepare(
        `INSERT INTO artifacts (id, session_id, filename, content_type, size, storage_kind, storage_key)
         VALUES (?, ?, ?, 'image/png', 10, 'local', ?)`,
      )
      .run(artifactId, sessionId, `${title}.png`, artifactId);
    await request(app)
      .post(`/api/projects/${PROJECT}/qa/plans/${run.plan_id}/runs/${run.id}/results`)
      .send({
        caseId,
        verdict: VERDICTS[title!],
        actual: VERDICTS[title!] === 'pass' ? 'Proof holds' : 'Settings page is blank',
        screenshotArtifactIds: [artifactId],
      })
      .expect(200);
  }
}

beforeAll(() => {
  initDb(mkdtempSync(path.join(tmpdir(), 'ah-qa-sweep-e2e-')));
  mkdirSync(path.join(root, '.agent-hub'), { recursive: true });
  writeFileSync(path.join(root, '.agent-hub', 'features.yaml'), FEATURES_YAML);
  getOrCreateBoard(getStmts(), PROJECT);
  const deps = {
    stmts: getStmts(),
    config: { dataDir: path.join(root, 'data'), engineValidModels: {} },
    findProject: (id: string) => (id === PROJECT ? project : null),
    findAgent: (id: string) => {
      const agent = project.agents!.find((a) => a.id === id);
      return agent ? { agent, project } : null;
    },
    broadcast,
    handleCancel: vi.fn(),
    // The agent execution boundary: accept the seed, then work in the background.
    handleChat: vi.fn(async (_ws: unknown, msg: any) => {
      seeds.push({ sessionId: msg.sessionId, content: msg.content });
      if (agentFinishesBeforeLaunchSettles) {
        agentWork = fakeQaAgent(msg.sessionId, msg.content);
        await agentWork;
        msg._onUserMessagePersisted?.(true);
        return;
      }
      msg._onUserMessagePersisted?.(true);
      agentWork = new Promise((r) => setTimeout(r, 0)).then(() =>
        fakeQaAgent(msg.sessionId, msg.content),
      );
    }),
  } as unknown as RouteDeps;
  app = express();
  app.use(express.json());
  app.use(createQaRoutes(deps));
  initReleaseSweeps(deps);
  updateReleaseSweepSettings(PROJECT, {
    targets: [{ environment: 'staging', enabled: true, targetUrl: 'https://staging.example.com' }],
  });
});

afterAll(() => __testResetReleaseSweeps());

describe('release sweep end to end', () => {
  it('runs from a deploy event to a finding card and summary that carry the screenshot', async () => {
    const deploymentId = `dep-${randomUUID()}`;
    observeBroadcastForReleaseSweep({
      type: 'deployment_update',
      projectId: PROJECT,
      deployment: {
        id: deploymentId,
        project_id: PROJECT,
        environment: 'staging',
        ref: 'abc1234',
        triggered_by: null,
        status: 'success',
        completed_at: new Date().toISOString(),
      },
    });

    await vi.waitFor(() => expect(seeds).toHaveLength(1));
    const seed = seeds[0]!;
    expect(seed.content).toContain('### Release sweep');
    expect(seed.content).toContain('https://staging.example.com');
    expect(seed.content).toContain('`browser` ReAct tool');
    expect(seed.content).toContain('- Columns render');

    await agentWork;
    await vi.waitFor(() => {
      const [sweep] = listReleaseSweeps(PROJECT);
      expect(sweep?.status).toBe('finished');
      expect(sweep?.features.find((f) => f.featureId === 'settings')?.findingCardId).toBeTruthy();
    });

    const [sweep] = listReleaseSweeps(PROJECT);
    expect(sweep).toMatchObject({
      deploymentId,
      environment: 'staging',
      sessionId: seed.sessionId,
      counts: { checked: 2, passed: 1, failed: 1, skipped: 0 },
    });
    const settings = sweep!.features.find((f) => f.featureId === 'settings')!;
    expect(settings).toMatchObject({ verdict: 'fail', actual: 'Settings page is blank' });
    expect(settings.screenshotArtifactIds).toHaveLength(1);
    const board = sweep!.features.find((f) => f.featureId === 'kanban-board')!;
    expect(board.findingCardId).toBeNull();

    const card = getStmts().getKanbanCard.get(settings.findingCardId!) as KanbanCardRow;
    expect(card).toMatchObject({ title: 'QA: Settings (staging)', labels: QA_FINDING_LABEL });
    expect(card.assignee).toBeNull();
    const screenshotPath = `/api/sessions/${encodeURIComponent(seed.sessionId)}/artifacts/${encodeURIComponent(settings.screenshotArtifactIds[0]!)}/content`;
    expect(card.description).toContain(`[Settings.png](${screenshotPath})`);
    expect(card.description).toContain('1. Open /settings\n2. Open settings');
    expect(card.description).toContain('Settings page is blank');

    expect(broadcast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'qa_update', action: 'sweep_finished', sweepId: sweep!.id }),
    );
  });

  it('closes the sweep and files the finding when the agent finishes before the launcher returns', async () => {
    agentFinishesBeforeLaunchSettles = true;
    try {
      const deploymentId = `dep-${randomUUID()}`;
      observeBroadcastForReleaseSweep({
        type: 'deployment_update',
        projectId: PROJECT,
        deployment: {
          id: deploymentId,
          project_id: PROJECT,
          environment: 'staging',
          ref: 'def5678',
          triggered_by: null,
          status: 'success',
          completed_at: new Date().toISOString(),
        },
      });
      await vi.waitFor(() => {
        const sweep = listReleaseSweeps(PROJECT).find((x) => x.deploymentId === deploymentId);
        expect(sweep?.status).toBe('finished');
        expect(sweep?.counts).toMatchObject({ checked: 2, passed: 1, failed: 1 });
        expect(sweep?.features.find((f) => f.featureId === 'settings')?.findingCardId).toBeTruthy();
      });
    } finally {
      agentFinishesBeforeLaunchSettles = false;
    }
  });
});
