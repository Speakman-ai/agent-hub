/**
 * "Run as session" dispatch for custom background agents: the session row is
 * created under the right agent, the chosen mode maps onto session_mode +
 * finalize_automation, chosen skills are staged for the first turn, and the
 * prompt is kicked off through the late-bound handleChat (mocked, no CLI).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project, Stmts } from './types.js';
import { extractForwardBlocks } from '../shared/utils/extractForwardBlocks.js';

const mocks = vi.hoisted(() => ({
  loadSkillByName: vi.fn(),
  loadSkillBody: vi.fn(),
  setSessionOwner: vi.fn(),
}));

vi.mock('./skill-invoke.js', () => ({
  loadSkillByName: mocks.loadSkillByName,
  loadSkillBody: mocks.loadSkillBody,
}));
vi.mock('./project-skill-paths.js', () => ({
  resolveProjectSkillsDir: () => '/tmp/project-skills/p1',
}));
vi.mock('./session-ownership.js', () => ({ setSessionOwner: mocks.setSessionOwner }));
const broadcastSessionCreated = vi.hoisted(() => vi.fn());
vi.mock('./session-checkpoint-rewind.js', () => ({ broadcastSessionCreated }));
vi.mock('./effective-model.js', () => ({
  resolveEffectiveEngineAndModel: () => ({ engine: 'claude-code', model: 'claude-opus-5-5' }),
}));
vi.mock('./project-paths.js', () => ({ resolveWorkspaceSkillsDir: () => '/tmp/skills' }));

const {
  dispatchBackgroundAgentSession,
  initBackgroundAgentSessionHook,
  resetBackgroundAgentSessionHook,
  resolveBackgroundSessionControl,
  pickBackgroundSessionAgent,
  BackgroundSessionDispatchError,
} = await import('./background-agent-session.js');

function fakeStmts() {
  return {
    createSession: { run: vi.fn() },
    updateSessionMode: { run: vi.fn() },
    updateSessionFinalizeAutomation: { run: vi.fn() },
    updateSessionPendingSkillContext: { run: vi.fn() },
    getSession: { get: vi.fn(() => ({ id: 's' })) },
    markSessionHidden: { run: vi.fn() },
    markSessionSpawnedFrom: { run: vi.fn() },
  };
}

function proj(over: Partial<Project> = {}): Project {
  return {
    id: 'p1',
    name: 'P',
    cwd: '/tmp/p1',
    ahw: '/tmp/p1/.ahw',
    agents: [
      { id: 'docs', name: 'Docs', role: 'docs', engine: 'claude-code' },
      { id: 'dev', name: 'Dev', role: 'dev', engine: 'claude-code' },
      { id: 'dev2', name: 'Dev 2', role: 'dev', engine: 'claude-code' },
    ],
    ...over,
  } as unknown as Project;
}

describe('resolveBackgroundSessionControl', () => {
  it('maps build levels to chat mode and modes to manual finalize', () => {
    expect(resolveBackgroundSessionControl('merge')).toEqual({
      sessionMode: 'chat',
      finalizeAutomation: 'merge',
    });
    expect(resolveBackgroundSessionControl('consult')).toEqual({
      sessionMode: 'consult',
      finalizeAutomation: 'manual',
    });
    // A stored autopilot value falls back to the default like any unknown value.
    expect(resolveBackgroundSessionControl('autopilot')).toEqual({
      sessionMode: 'chat',
      finalizeAutomation: 'manual',
    });
    expect(resolveBackgroundSessionControl('bogus').finalizeAutomation).toBe('manual');
  });
});

describe('pickBackgroundSessionAgent', () => {
  it('defaults to the first eligible agent and refuses helper roles', () => {
    expect(pickBackgroundSessionAgent(proj(), null)?.id).toBe('dev');
    expect(pickBackgroundSessionAgent(proj(), 'dev2')?.id).toBe('dev2');
    expect(pickBackgroundSessionAgent(proj(), 'docs')).toBeNull();
  });

  it('lets Orchestrate start only agents marked Dev', async () => {
    const { resolveOrchestrateForwardAgent } = await import('./background-agent-session.js');
    const agents = [
      { id: 'docs', name: 'Docs', role: 'docs', engine: 'claude-code' },
      { id: 'writer', name: 'Writer', role: 'sub', engine: 'claude-code', isDev: false },
      { id: 'fe', name: 'Frontend', role: 'sub', engine: 'claude-code', isDev: true },
    ];
    expect(resolveOrchestrateForwardAgent(agents, 'docs')).toEqual({
      error: 'Agent "docs" is not marked as Dev',
    });
    expect(resolveOrchestrateForwardAgent(agents, 'writer')).toEqual({
      error: 'Agent "writer" is not marked as Dev',
    });
    expect(resolveOrchestrateForwardAgent(agents, 'fe')).toEqual({ agentId: 'fe' });
    expect(resolveOrchestrateForwardAgent(agents, null)).toEqual({ agentId: 'fe' });
  });
});

describe('dispatchBackgroundAgentSession', () => {
  let stmts: ReturnType<typeof fakeStmts>;
  let handleChat: ReturnType<typeof vi.fn<(ws: unknown, msg: unknown) => Promise<void>>>;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.loadSkillBody.mockReset();
    stmts = fakeStmts();
    handleChat = vi.fn<(ws: unknown, msg: unknown) => Promise<void>>().mockResolvedValue(undefined);
    initBackgroundAgentSessionHook({
      stmts: stmts as unknown as Stmts,
      config: {} as never,
      handleChat,
      broadcast: vi.fn(),
    });
    mocks.loadSkillByName.mockImplementation(({ name }: { name: string }) =>
      name === 'missing' ? '## Skill Load Error\nnope' : `## Loaded Skill: ${name}`,
    );
  });

  it('uses an explicit session name instead of the background label', () => {
    dispatchBackgroundAgentSession(
      proj(),
      { id: 'a1', name: 'Ad hoc', prompt: 'Do it', runAsSession: true },
      { sessionName: 'Fix login redirect' },
    );
    expect(stmts.createSession.run.mock.calls[0]![2]).toBe('Fix login redirect');
  });

  it('marks a hidden session before its kickoff and announces no session_created', () => {
    const { sessionId } = dispatchBackgroundAgentSession(
      proj(),
      { id: 'a1', name: 'Digest', prompt: 'Summarise', runAsSession: true },
      { hidden: true },
    );
    expect(stmts.markSessionHidden.run).toHaveBeenCalledWith(sessionId);
    expect(stmts.markSessionHidden.run.mock.invocationCallOrder[0]!).toBeLessThan(
      handleChat.mock.invocationCallOrder[0]!,
    );
    expect(broadcastSessionCreated).not.toHaveBeenCalled();
  });

  it('stamps spawned_from_session_id before the session is announced', () => {
    dispatchBackgroundAgentSession(
      proj(),
      { id: 'a1', name: 'Fix login', prompt: 'Fix it', runAsSession: true },
      { sessionName: 'Fix login', spawnedFromSessionId: 'parent-1', sessionId: 'child-1' },
    );
    expect(stmts.markSessionSpawnedFrom.run).toHaveBeenCalledWith('parent-1', 'child-1');
    expect(stmts.markSessionSpawnedFrom.run.mock.invocationCallOrder[0]!).toBeLessThan(
      stmts.getSession.get.mock.invocationCallOrder[0]!,
    );
  });

  it('does not stamp a parent when the dispatch was not from Orchestrate', () => {
    dispatchBackgroundAgentSession(proj(), {
      id: 'a1',
      name: 'Triage',
      prompt: 'Look',
      runAsSession: true,
    });
    expect(stmts.markSessionSpawnedFrom.run).not.toHaveBeenCalled();
  });

  it('announces a normal session and leaves it visible', () => {
    dispatchBackgroundAgentSession(proj(), {
      id: 'a1',
      name: 'Triage',
      prompt: 'Go',
      runAsSession: true,
    });
    expect(stmts.markSessionHidden.run).not.toHaveBeenCalled();
    expect(broadcastSessionCreated).toHaveBeenCalledTimes(1);
  });

  it('creates the session in the chosen mode with skills staged and the prompt sent', () => {
    const result = dispatchBackgroundAgentSession(proj(), {
      id: 'a1',
      name: 'Triage',
      prompt: 'Triage new cards',
      ownerUserId: 'user-9',
      runAsSession: true,
      sessionMode: 'consult',
      sessionAgentId: 'dev2',
      skills: ['agent-hub-kanban', 'missing'],
    });

    expect(result.agentId).toBe('dev2');
    expect(result.skippedSkills).toEqual(['missing']);
    const createArgs = stmts.createSession.run.mock.calls[0]!;
    expect(createArgs[1]).toBe('dev2');
    expect(createArgs[2]).toBe('[Background] Triage');
    expect(mocks.setSessionOwner).toHaveBeenCalledWith(result.sessionId, 'user-9');
    expect(stmts.updateSessionMode.run).toHaveBeenCalledWith('consult', result.sessionId);
    expect(stmts.updateSessionFinalizeAutomation.run).toHaveBeenCalledWith(
      'manual',
      result.sessionId,
    );
    expect(stmts.updateSessionPendingSkillContext.run).toHaveBeenCalledWith(
      '## Loaded Skill: agent-hub-kanban',
      result.sessionId,
    );
    expect(handleChat).toHaveBeenCalledWith(null, {
      type: 'chat',
      agentId: 'dev2',
      sessionId: result.sessionId,
      content: 'Triage new cards',
    });
  });

  it('loads a skill saved in the project skill store from that store', () => {
    mocks.loadSkillBody.mockImplementation((name: string) =>
      name === 'saved-routine' ? { name } : null,
    );
    dispatchBackgroundAgentSession(proj(), {
      id: 'a1',
      name: 'Routine',
      prompt: 'Run it',
      skills: ['saved-routine', 'agent-hub-kanban'],
    });
    const dirs = mocks.loadSkillByName.mock.calls.map(
      (c) => (c[0] as { name: string; paths: { skillsDir: string } }).paths.skillsDir,
    );
    expect(dirs).toEqual(['/tmp/project-skills/p1', '/tmp/skills']);
  });

  it('leaves build-level sessions in chat mode', () => {
    const result = dispatchBackgroundAgentSession(proj(), {
      id: 'a1',
      name: 'Fixer',
      prompt: 'Fix lint',
      runAsSession: true,
      sessionMode: 'push',
    });
    expect(stmts.updateSessionMode.run).not.toHaveBeenCalled();
    expect(stmts.updateSessionFinalizeAutomation.run).toHaveBeenCalledWith(
      'push',
      result.sessionId,
    );
    expect(stmts.updateSessionPendingSkillContext.run).not.toHaveBeenCalled();
  });

  it('rejects ship levels on workflow projects', () => {
    expect(() =>
      dispatchBackgroundAgentSession(proj({ mode: 'workflow' } as Partial<Project>), {
        id: 'a1',
        name: 'X',
        prompt: 'x',
        sessionMode: 'merge',
      }),
    ).toThrow(BackgroundSessionDispatchError);
    expect(stmts.createSession.run).not.toHaveBeenCalled();
  });

  it('starts a consult card forwarded from Hub on a workflow project', () => {
    const card = extractForwardBlocks(
      '```agenthub:forward\n' +
        JSON.stringify({ projectId: 'p1', agentId: 'a', prompt: 'Triage', mode: 'consult' }) +
        '\n```',
    ).forwards[0];
    expect(card.mode).toBe('consult');
    const result = dispatchBackgroundAgentSession(proj({ mode: 'workflow' } as Partial<Project>), {
      id: 'a1',
      name: card.name,
      prompt: card.prompt,
      runAsSession: true,
      sessionMode: card.mode,
    });
    expect(stmts.updateSessionMode.run).toHaveBeenCalledWith('consult', result.sessionId);
  });

  it.each([undefined, null])(
    'defaults a workflow project with sessionMode=%s to consult',
    (sessionMode) => {
      const result = dispatchBackgroundAgentSession(
        proj({ mode: 'workflow' } as Partial<Project>),
        {
          id: 'a1',
          name: 'X',
          prompt: 'x',
          runAsSession: true,
          sessionMode,
        },
      );
      expect(stmts.updateSessionMode.run).toHaveBeenCalledWith('consult', result.sessionId);
      expect(stmts.updateSessionFinalizeAutomation.run).toHaveBeenCalledWith(
        'manual',
        result.sessionId,
      );
    },
  );

  it('defaults a dev project with no sessionMode to Build (chat + manual)', () => {
    const result = dispatchBackgroundAgentSession(proj(), {
      id: 'a1',
      name: 'X',
      prompt: 'x',
      runAsSession: true,
    });
    expect(stmts.updateSessionMode.run).not.toHaveBeenCalled();
    expect(stmts.updateSessionFinalizeAutomation.run).toHaveBeenCalledWith(
      'manual',
      result.sessionId,
    );
  });

  it('reports a rejected first turn through onKickoffError', async () => {
    handleChat.mockRejectedValue(new Error('engine unavailable'));
    const onKickoffError = vi.fn();
    dispatchBackgroundAgentSession(
      proj(),
      { id: 'a1', name: 'X', prompt: 'x', runAsSession: true },
      { onKickoffError },
    );
    await vi.waitFor(() => expect(onKickoffError).toHaveBeenCalledWith('engine unavailable'));
  });

  it('throws when the hook is not wired', () => {
    resetBackgroundAgentSessionHook();
    expect(() =>
      dispatchBackgroundAgentSession(proj(), { id: 'a1', name: 'X', prompt: 'x' }),
    ).toThrow(/not initialised/);
  });
});
