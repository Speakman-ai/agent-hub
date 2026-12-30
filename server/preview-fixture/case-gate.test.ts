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
  CASE_GATE_AUTO_TESTED_SESSION,
  CASE_GATE_FAILED_SESSION,
  CASE_GATE_FIX_ROUND_SESSION,
  CASE_GATE_KEPT_PASS_SESSION,
  CASE_GATE_TESTED_SESSION,
  CASE_GATE_WAITING_SESSION,
  seedFixtureCaseGate,
} from './case-gate.js';
import type { MessageRow } from '../types.js';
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
  const held = sessions.filter(
    (s) =>
      ![
        CASE_GATE_TESTED_SESSION,
        CASE_GATE_FIX_ROUND_SESSION,
        CASE_GATE_KEPT_PASS_SESSION,
      ].includes(s.name),
  );
  expect(held.map((s) => `${s.name}: ${s.needs_input} ${s.state}`).sort()).toEqual([
    `${CASE_GATE_FAILED_SESSION}: acceptance_cases needs_input`,
    `${CASE_GATE_WAITING_SESSION}: acceptance_cases needs_input`,
  ]);
  for (const s of held) {
    expect(computeSessionNeedsInput(getStmts(), s.id)).toBe('acceptance_cases');
  }
  const cards = (await agent.get(`/api/projects/${projectId}/board/cards`).expect(200))
    .body as Array<{ title: string; acceptance_case_waiting: boolean }>;
  expect(cards.filter((c) => c.acceptance_case_waiting).map((c) => c.title)).toEqual([
    CASE_GATE_WAITING_SESSION,
  ]);

  for (const [id, name, result, approvedBy, origins] of [
    [projectId, CASE_GATE_TESTED_SESSION, 'passed', 'user', ['approved', 'approved', 'diff']],
    [projectId, CASE_GATE_FIX_ROUND_SESSION, 'failed', 'user', ['approved', 'diff']],
    [projectId, CASE_GATE_KEPT_PASS_SESSION, 'passed', 'user', ['approved', 'diff']],
    [`${projectId}-desk`, CASE_GATE_AUTO_TESTED_SESSION, 'passed', 'auto', ['approved', 'diff']],
  ] as const) {
    const page = (await agent.get(`/api/projects/${id}/qa/history`).expect(200)).body;
    const entry = page.entries.find((e: { name: string }) => e.name === name);
    expect(entry).toMatchObject({ result });
    const detail = (await agent.get(`/api/projects/${id}/qa/history/${entry.id}`).expect(200)).body;
    expect(detail.rounds).toHaveLength(1);
    const { plan, cases } = detail.rounds[0].progress;
    expect(plan).toMatchObject({ source: 'card_plan', approvedBy });
    expect(cases.map((c: { origin: string }) => c.origin)).toEqual(origins);
  }

  const { entries } = (await agent.get(`/api/projects/${projectId}/qa/history`).expect(200)).body;
  const kept = entries.filter((e: { name: string }) => e.name === CASE_GATE_KEPT_PASS_SESSION);
  expect(kept).toHaveLength(2);
  const newest = (await agent.get(`/api/projects/${projectId}/qa/history/${kept[0].id}`)).body;
  expect(newest.rounds[0].progress.outcome).toMatchObject({ reasonCode: 'kept_after_rebase' });

  const fixed = sessions.find((s) => s.name === CASE_GATE_FIX_ROUND_SESSION)!;
  const messages = getStmts().getMessages.all(fixed.id) as MessageRow[];
  expect(messages.map((m) => (m.metadata ? JSON.parse(m.metadata).kind : m.role))).toEqual([
    ...['user', 'assistant', 'finalize_qa_round', 'finalize_fix_dispatch'],
  ]);
  expect(messages.at(-1)!.content).toContain(
    'Case 1: "The chosen pickup time is on the order"\nThis case was approved before the build.',
  );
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
