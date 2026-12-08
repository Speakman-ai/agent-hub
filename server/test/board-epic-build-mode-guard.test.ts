import type supertest from 'supertest';
import { AGENT_HUB_SESSION_ID_HEADER } from '../kanban-caller-session.js';
import {
  EPIC_BUILD_MODE_REFUSAL,
  EPIC_NEEDS_USER_CONFIRMATION,
  callerAgentSessionId,
  epicBuildModeRefusal,
  epicCreateRefusal,
} from '../epic-build-mode-guard.js';
import { getRequest, createProject, createAgent, createSession } from './helpers.js';

let request: supertest.Agent;

beforeAll(async () => {
  request = await getRequest();
}, 60_000);

describe('epicBuildModeRefusal', () => {
  it('refuses a Build mode session without the user confirmation', () => {
    expect(epicBuildModeRefusal({ session_mode: 'chat' }, undefined)).toBe(EPIC_BUILD_MODE_REFUSAL);
    expect(epicBuildModeRefusal({ session_mode: null }, false)).toBe(EPIC_BUILD_MODE_REFUSAL);
  });

  it('allows Build mode with confirmation, and other modes or no session', () => {
    expect(epicBuildModeRefusal({ session_mode: 'chat' }, true)).toBeNull();
    expect(epicBuildModeRefusal({ session_mode: 'scoping' }, undefined)).toBeNull();
    expect(epicBuildModeRefusal(undefined, undefined)).toBeNull();
  });
});

function fakeReq(header: string | undefined, spawn?: string) {
  return {
    get: (name: string) =>
      name.toLowerCase() === AGENT_HUB_SESSION_ID_HEADER ? header : undefined,
    authSpawnSessionId: spawn,
  } as Parameters<typeof epicCreateRefusal>[0];
}

describe('epicCreateRefusal caller identity', () => {
  const sessions: Record<string, { session_mode: string }> = {
    build: { session_mode: 'chat' },
    epic: { session_mode: 'scoping' },
  };
  const lookup = (id: string) => sessions[id];

  it('uses the spawn-bound session over a conflicting header', () => {
    expect(callerAgentSessionId(fakeReq('epic', 'build'))).toBe('build');
    expect(epicCreateRefusal(fakeReq('epic', 'build'), lookup, undefined)).toBe(
      EPIC_BUILD_MODE_REFUSAL,
    );
  });

  it('ignores a nonexistent header id when a bound session exists', () => {
    expect(epicCreateRefusal(fakeReq('missing', 'build'), lookup, undefined)).toBe(
      EPIC_BUILD_MODE_REFUSAL,
    );
    expect(epicCreateRefusal(fakeReq('missing', 'epic'), lookup, undefined)).toBeNull();
  });

  it('refuses an unknown session id without the user confirmation', () => {
    expect(epicCreateRefusal(fakeReq(undefined, 'missing'), lookup, undefined)).toBe(
      EPIC_BUILD_MODE_REFUSAL,
    );
    expect(epicCreateRefusal(fakeReq('missing'), lookup, undefined)).toBe(EPIC_BUILD_MODE_REFUSAL);
    expect(epicCreateRefusal(fakeReq('missing'), lookup, true)).toBeNull();
  });

  it('falls back to the header only without a bound session', () => {
    expect(epicCreateRefusal(fakeReq('epic'), lookup, undefined)).toBeNull();
    expect(epicCreateRefusal(fakeReq(undefined), lookup, undefined)).toBeNull();
  });
});

describe('POST /board/epics from an agent session', () => {
  async function sessionIn(mode?: string) {
    const project = await createProject();
    const projectId = project.id as string;
    const agent = await createAgent({ projectId, name: 'Epic Guard Agent' });
    const session = await createSession({ agentId: agent.id as string });
    if (mode) {
      const { stmts } = await import('../db.js');
      if (!stmts) throw new Error('stmts not initialized');
      stmts.updateSessionMode.run(mode, session.id as string);
    }
    return { projectId, sessionId: session.id as string };
  }

  it('refuses a Build mode session that did not ask the user', async () => {
    const { projectId, sessionId } = await sessionIn();
    const res = await request
      .post(`/api/projects/${projectId}/board/epics`)
      .set(AGENT_HUB_SESSION_ID_HEADER, sessionId)
      .send({ name: 'Unasked epic' })
      .expect(409);
    expect(res.body).toMatchObject({ code: EPIC_NEEDS_USER_CONFIRMATION });
    expect((res.body as { error: string }).error).toContain(
      'Do you want to create an epic for this?',
    );
  });

  it('still refuses when the body opts out of session linking', async () => {
    const { projectId, sessionId } = await sessionIn();
    await request
      .post(`/api/projects/${projectId}/board/epics`)
      .set(AGENT_HUB_SESSION_ID_HEADER, sessionId)
      .send({ name: 'Unasked epic', sessionId: null })
      .expect(409);
  });

  it('creates the epic once the user said yes', async () => {
    const { projectId, sessionId } = await sessionIn();
    await request
      .post(`/api/projects/${projectId}/board/epics`)
      .set(AGENT_HUB_SESSION_ID_HEADER, sessionId)
      .send({ name: 'Confirmed epic', confirmedByUser: true })
      .expect(200);
  });

  it('lets an Epic mode session create epics without asking', async () => {
    const { projectId, sessionId } = await sessionIn('scoping');
    await request
      .post(`/api/projects/${projectId}/board/epics`)
      .set(AGENT_HUB_SESSION_ID_HEADER, sessionId)
      .send({ name: 'Scoped epic' })
      .expect(200);
  });

  it('refuses a nonexistent session id in the header', async () => {
    const project = await createProject();
    await request
      .post(`/api/projects/${project.id as string}/board/epics`)
      .set(AGENT_HUB_SESSION_ID_HEADER, 'no-such-session')
      .send({ name: 'Ghost epic' })
      .expect(409);
  });

  it('leaves epics created from the board UI alone', async () => {
    const project = await createProject();
    await request
      .post(`/api/projects/${project.id as string}/board/epics`)
      .send({ name: 'Human epic' })
      .expect(200);
  });
});
