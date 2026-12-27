/**
 * Conference rooms are gone; multi-agent sessions stay because the Finalize
 * reviewer joins the work session through them. This runs a reviewer turn
 * against the real app and database (only the CLI is faked) and checks the
 * session behaves like any other session before, during and after.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import type { Readable } from 'stream';
import type { ChildProcess } from 'child_process';
import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

vi.mock('../per-user-cli-spawn.js', () => ({
  resolveSessionCliSpawnEnv: vi.fn(() => ({})),
}));

import { createAgent, createProject, createSession, getRequest } from './helpers.js';
import { runReviewerTurn } from '../finalize/in-session-reviewer.js';
import config from '../config.js';
import type { KanbanCardRow, Project, SessionAgentRow } from '../types.js';

const here = path.dirname(fileURLToPath(import.meta.url));

class FakeStream extends EventEmitter {}
class FakeProc extends EventEmitter {
  stdout = new FakeStream() as unknown as Readable;
  stderr = new FakeStream() as unknown as Readable;
  stdin = null;
  pid = 4321;
  kill(): boolean {
    setImmediate(() => this.emit('close', 0));
    return true;
  }
}

beforeAll(async () => {
  await getRequest();
}, 60_000);

describe('conference rooms are removed', () => {
  it('serves no room routes', async () => {
    const request = await getRequest();
    const project = await createProject();
    for (const [method, url] of [
      ['get', '/api/rooms'],
      ['post', '/api/rooms'],
      ['get', `/api/projects/${project.id}/rooms`],
      ['post', '/api/rooms/r1/summarize'],
      ['get', '/api/rooms/r1/messages'],
    ] as const) {
      const res = await request[method](url).send({});
      expect(res.status, `${method.toUpperCase()} ${url}`).toBe(404);
    }
  });

  it('ships no room modules or room routes in the OpenAPI spec', () => {
    const serverFiles = readdirSync(path.join(here, '..'));
    const routeFiles = readdirSync(path.join(here, '..', 'routes'));
    expect(serverFiles.filter((f) => /^room/.test(f))).toEqual([]);
    expect(routeFiles.filter((f) => /^rooms?\b/.test(f))).toEqual([]);
    const spec = readFileSync(path.join(here, '..', '..', 'docs', 'api', 'openapi.yaml'), 'utf8');
    const paths = spec.split('\n').filter((l) => /^ {2}\/api\//.test(l));
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.filter((p) => /\/rooms?\b/.test(p))).toEqual([]);
  });
});

describe('reviewer multi-agent session', () => {
  it('joins the session for its turn, posts its review, then leaves', async () => {
    const request = await getRequest();
    const { routeDeps } = await import('../index.js');
    const project = await createProject();
    const dev = await createAgent({ projectId: project.id as string, name: 'Dev' });
    const reviewer = await createAgent({
      projectId: project.id as string,
      name: 'Reviewer',
      role: 'reviewer',
    });
    const session = await createSession({ agentId: dev.id as string, name: 'Feature work' });
    const liveProject = routeDeps.findProject(project.id as string) as Project;
    expect(liveProject.agents.find((a) => a.id === reviewer.id)?.role).toBe('reviewer');
    const sessionId = session.id as string;
    expect(sessionId).toBeTruthy();

    const rosterDuringTurn: SessionAgentRow[][] = [];
    const spawnFn = (() => {
      rosterDuringTurn.push(routeDeps.stmts.getSessionAgents.all(sessionId) as SessionAgentRow[]);
      const proc = new FakeProc();
      setImmediate(() => {
        const text =
          'Looks good.\n\n<agenthub:review-verdict>\n{"verdict":"approved","threads":[]}\n</agenthub:review-verdict>';
        proc.stdout.emit(
          'data',
          Buffer.from(
            JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } }) +
              '\n',
          ),
        );
        proc.stdout.emit(
          'data',
          Buffer.from(JSON.stringify({ type: 'result', is_error: false }) + '\n'),
        );
        proc.emit('close', 0);
      });
      return proc as unknown as ChildProcess;
    }) as unknown as typeof import('child_process').spawn;

    const broadcasts: Array<Record<string, unknown>> = [];
    const result = await runReviewerTurn(
      {
        stmts: routeDeps.stmts,
        broadcast: (m: Record<string, unknown>) => broadcasts.push(m),
        getEnrichedAgent: routeDeps.getEnrichedAgent,
        findAgent: () => ({
          project: liveProject,
          agent: routeDeps.getEnrichedAgent(reviewer.id as string)!,
        }),
        buildEnrichedPrompt: () => 'REVIEWER PROMPT',
        getClaudeBin: () => '/fake/claude',
        getCursorBin: () => '/fake/cursor',
        getGeminiBin: () => '/fake/gemini',
        getCodexBin: () => '/fake/codex',
        getGrokBin: () => '/fake/grok',
        getConfig: () => config,
        spawn: spawnFn,
        timeoutMs: 5_000,
        log: () => {},
        readAccess: { check: async () => ({ mode: 'sandbox' as const, file: 'package.json' }) },
      } as never,
      {
        runId: 'run-e2e',
        worktreePath: '/tmp',
        card: { id: 'card-e2e', title: 'Feature work', description: '' } as KanbanCardRow,
        project: liveProject,
        inputs: {
          baseSha: 'aaa',
          headSha: 'bbb',
          changedFiles: ['server/x.ts'],
          unifiedDiff: 'diff --git a/server/x.ts b/server/x.ts\n+x\n',
        },
        sessionId,
      } as never,
    );

    expect(result.verdict).toBe('approved');
    // The reviewer was a participant while its CLI ran.
    expect(rosterDuringTurn.length).toBeGreaterThan(0);
    expect(rosterDuringTurn[0]!.map((r) => r.agent_id)).toContain(reviewer.id);
    // Clients heard the roster change through the normal session-updated event.
    expect(
      broadcasts.some(
        (b) =>
          b.type === 'session-updated' &&
          ((b.session as { agents?: Array<{ id: string }> }).agents ?? []).some(
            (a) => a.id === reviewer.id,
          ),
      ),
    ).toBe(true);
    // It left afterwards; the session is an ordinary single-agent session again.
    expect(routeDeps.stmts.getSessionAgents.all(sessionId)).toEqual([]);

    const detail = await request.get(`/api/sessions/${sessionId}`).expect(200);
    expect(detail.body.id).toBe(sessionId);

    const listed = await request.get(`/api/agents/${dev.id}/sessions`).expect(200);
    const rows = (Array.isArray(listed.body) ? listed.body : listed.body.sessions) as Array<{
      id: string;
    }>;
    expect(rows.map((s) => s.id)).toContain(sessionId);

    const msgs = await request.get(`/api/sessions/${sessionId}/messages`).expect(200);
    const list = (Array.isArray(msgs.body) ? msgs.body : msgs.body.messages) as Array<{
      role: string;
      content: string;
      agent_id?: string | null;
    }>;
    const review = list.find((m) => m.role === 'assistant' && m.agent_id === reviewer.id);
    expect(review?.content).toBe('Looks good.');
  });
});
