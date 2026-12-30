import { execFileSync } from 'node:child_process';
import path from 'node:path';
import type supertest from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { getStmts } from '../db.js';
import { findProject } from '../project-model.js';
import { computeSessionNeedsInput } from '../session-needs-input.js';
import { buildAcceptanceCaseSeed } from '../card-case-seed.js';
import { parseQaCasesAnswer } from '../finalize/qa-plan-block.js';
import { getRequest } from '../test/helpers.js';
import {
  CASE_GATE_FAILED_SESSION,
  CASE_GATE_WAITING_SESSION,
  seedFixtureCaseGate,
} from './case-gate.js';
import type { HubRequest } from './seed.js';

let agent: supertest.Agent;
const request: HubRequest = async (method, url, body) => {
  const req = agent[method.toLowerCase() as 'get' | 'post'](url);
  const res = await (body && 'json' in body ? req.send(body.json as object) : req);
  return { status: res.status, body: res.body };
};
beforeAll(async () => {
  agent = await getRequest();
}, 60_000);

it('leaves a project whose sessions wait for their acceptance cases, once', async () => {
  const projectId = `corner-${Date.now()}`;
  const seed = () => seedFixtureCaseGate({ request, cwd: '/tmp', projectId });
  expect(await seed()).toBe(true);
  expect(await seed()).toBe(false);
  expect(findProject(projectId)).toMatchObject({
    acceptanceCases: 'on',
    acceptanceCasesApproval: 'person',
  });
  const sessions = (await agent.get(`/api/agents/${projectId}-dev/sessions`).expect(200))
    .body as Array<{ id: string; name: string; needs_input: string; state: string }>;
  expect(sessions.map((s) => `${s.name}: ${s.needs_input} ${s.state}`).sort()).toEqual([
    `${CASE_GATE_FAILED_SESSION}: acceptance_cases needs_input`,
    `${CASE_GATE_WAITING_SESSION}: acceptance_cases needs_input`,
  ]);
  for (const s of sessions) {
    expect(computeSessionNeedsInput(getStmts(), s.id)).toBe('acceptance_cases');
  }
  const cards = (await agent.get(`/api/projects/${projectId}/board/cards`).expect(200))
    .body as Array<{ title: string; acceptance_case_waiting: boolean }>;
  expect(cards.filter((c) => c.acceptance_case_waiting).map((c) => c.title)).toEqual([
    CASE_GATE_WAITING_SESSION,
  ]);
});

describe('the stand-in CLI, asked for acceptance cases', () => {
  const answer = (requestText: string) => {
    const prompt = buildAcceptanceCaseSeed({
      ...{ projectId: 'corner-shop', card: null, request: requestText, decisions: null },
      ...{ features: null, environments: [], maxCases: 8 },
    });
    const cli = path.join(import.meta.dirname, 'fake-agent-cli.sh');
    const out = execFileSync(cli, ['--print', '--', prompt], { input: '', encoding: 'utf8' });
    const result = out
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { type: string; result?: string })
      .find((e) => e.type === 'result');
    return parseQaCasesAnswer(result?.result ?? '')?.kind ?? null;
  };
  it('writes a case, or what the request tells it to', () => {
    expect(answer('Add a contact page')).toBe('cases');
    expect(answer('Rename a file, nothing to test here')).toBe('nothing_to_test');
    expect(answer('These cases cannot be drafted')).toBeNull();
  });
});
