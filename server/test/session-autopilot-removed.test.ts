/**
 * Autopilot session mode is gone. Stored rows that still carry the mode or
 * its config load as plain chat sessions, and nothing can turn it back on.
 */

import './setup.js';
import express from 'express';
import supertest from 'supertest';
import { readFileSync, existsSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, it, expect, beforeAll } from 'vitest';
import { createProject, createAgent, getRequest } from './helpers.js';
import type { RouteDeps } from '../types.js';
import { stripComments } from '../../shared/sourceComments.js';

const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let request: supertest.Agent;
let agentId: string;
let rawDb: ReturnType<(typeof import('../db.js'))['getDb']>;

beforeAll(async () => {
  await getRequest();
  const createSessionRoutes = (await import('../routes/sessions.js')).default;
  const { getStmts, getDb } = await import('../db.js');
  const { findAgent, findProject, getEnrichedAgent } = await import('../project-model.js');
  rawDb = getDb();
  const app = express();
  app.use(express.json());
  app.use(
    createSessionRoutes({
      stmts: getStmts(),
      findAgent,
      findProject,
      getEnrichedAgent,
      broadcast: () => {},
      activeProcesses: new Map(),
      config: { engineValidModels: {}, engineDefaultModels: {} },
    } as unknown as RouteDeps),
  );
  request = supertest.agent(app);
  const project = await createProject({ id: 'no-autopilot-proj', name: 'NoAP', cwd: '/tmp' });
  const agent = await createAgent({
    projectId: project.id as string,
    id: 'no-autopilot-agent',
    name: 'No Autopilot Agent',
  });
  agentId = agent.id as string;
});

async function newSession(name: string): Promise<string> {
  const res = await request.post(`/api/agents/${agentId}/sessions`).send({ name }).expect(200);
  return res.body.id as string;
}

describe('retired autopilot session mode', () => {
  it('rejects autopilot on create', async () => {
    await request
      .post(`/api/agents/${agentId}/sessions`)
      .send({ name: 'AP', session_mode: 'autopilot' })
      .expect(400);
  });

  it('rejects autopilot on PATCH and PUT mode', async () => {
    const id = await newSession('patch-me');
    await request.patch(`/api/sessions/${id}`).send({ session_mode: 'autopilot' }).expect(400);
    await request.put(`/api/sessions/${id}/mode`).send({ mode: 'autopilot' }).expect(400);
  });

  it('has no start or unstick route', async () => {
    const id = await newSession('no-route');
    await request.post(`/api/sessions/${id}/autopilot`).send({}).expect(404);
    await request.post(`/api/sessions/${id}/autopilot/unstick`).send({}).expect(404);
  });

  it('loads a stale autopilot row as a chat session', async () => {
    const id = await newSession('stale');
    rawDb
      .prepare(
        "UPDATE sessions SET session_mode = 'autopilot', autopilot_session_config = ? WHERE id = ?",
      )
      .run(JSON.stringify({ status: 'running', branch: 'autopilot/x' }), id);
    const res = await request.get(`/api/sessions/${id}`).expect(200);
    expect(res.body.session_mode).toBe('chat');
    expect(res.body).not.toHaveProperty('autopilot_session_config');
    expect(res.body).not.toHaveProperty('autopilot');
    expect(res.body).not.toHaveProperty('can_autopilot_mainline');
  });
});

describe('boot wiring', () => {
  it('does not start the mainline reconciler or deploy watcher', () => {
    const index = stripComments(
      'index.ts',
      readFileSync(path.join(SERVER_DIR, 'index.ts'), 'utf8'),
    );
    expect(index).not.toMatch(/MainlineDeployWatcher|mainline-reconciler|MainlineSlot/);
    for (const mod of [
      'autopilot-mainline-reconciler.ts',
      'autopilot-mainline-deploy-watcher.ts',
      'autopilot-mainline-deploy-wiring.ts',
      'session-autopilot-slot.ts',
    ]) {
      expect(existsSync(path.join(SERVER_DIR, mod))).toBe(false);
    }
  });
});
