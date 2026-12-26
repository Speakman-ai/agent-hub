import { describe, it, expect } from 'vitest';
import {
  sessionModeChanged,
  buildSessionModeTurnNotice,
  buildSessionModeTurnTag,
  turnModeSettings,
  SESSION_MODES,
  DEFAULT_SESSION_MODE,
  isSessionMode,
  normalizeSessionMode,
  isDesignModeActive,
  isSkillBuilderModeActive,
  isSkillBuilderEligibleAgent,
  isConsultModeActive,
  isEpicRunningSession,
  isOrchestrateModeActive,
  sessionHostsSpawnedWorkers,
  orchestrateSpawnParentId,
  isHubModeActive,
  isNonShippingSessionBehavior,
  isShippingCompatibleSessionMode,
  resolveCliWorkspaceAccess,
  defaultSessionModeForProject,
  sessionHasUsableWorktree,
  epicModeDispatchError,
} from './session-mode.js';

describe('session-mode helpers', () => {
  it('exposes the canonical mode list with chat as the default', () => {
    expect(SESSION_MODES).toEqual([
      'chat',
      'design',
      'scoping',
      'skill-builder',
      'consult',
      'orchestrate',
      'hub',
      'qa',
      'no-guardrails',
    ]);
    expect(DEFAULT_SESSION_MODE).toBe('chat');
    expect(SESSION_MODES).toContain(DEFAULT_SESSION_MODE);
  });

  describe('isSessionMode', () => {
    it('accepts the canonical values only', () => {
      expect(isSessionMode('chat')).toBe(true);
      expect(isSessionMode('design')).toBe(true);
      expect(isSessionMode('scoping')).toBe(true);
      expect(isSessionMode('skill-builder')).toBe(true);
      expect(isSessionMode('consult')).toBe(true);
    });

    it('rejects unknown strings and non-strings', () => {
      expect(isSessionMode('build')).toBe(false);
      expect(isSessionMode('autopilot')).toBe(false);
      expect(isSessionMode('DESIGN')).toBe(false);
      expect(isSessionMode('')).toBe(false);
      expect(isSessionMode(null)).toBe(false);
      expect(isSessionMode(undefined)).toBe(false);
      expect(isSessionMode(0)).toBe(false);
      expect(isSessionMode({})).toBe(false);
    });
  });

  describe('normalizeSessionMode', () => {
    it('passes through valid modes', () => {
      expect(normalizeSessionMode('chat')).toBe('chat');
      expect(normalizeSessionMode('design')).toBe('design');
      expect(normalizeSessionMode('scoping')).toBe('scoping');
      expect(normalizeSessionMode('skill-builder')).toBe('skill-builder');
    });

    it('collapses null / undefined / unknown to the default (legacy rows)', () => {
      expect(normalizeSessionMode(null)).toBe('chat');
      expect(normalizeSessionMode(undefined)).toBe('chat');
      expect(normalizeSessionMode('deploy')).toBe('chat');
      expect(normalizeSessionMode('')).toBe('chat');
      expect(normalizeSessionMode(42)).toBe('chat');
    });
  });

  describe('isDesignModeActive', () => {
    it('is true only when the row is explicitly in design mode', () => {
      expect(isDesignModeActive({ session_mode: 'design' })).toBe(true);
    });

    it('is false for chat, legacy (null/absent), and unknown values', () => {
      expect(isDesignModeActive({ session_mode: 'chat' })).toBe(false);
      expect(isDesignModeActive({ session_mode: null })).toBe(false);
      expect(isDesignModeActive({})).toBe(false);
      expect(isDesignModeActive(null)).toBe(false);
      expect(isDesignModeActive(undefined)).toBe(false);
      expect(isDesignModeActive({ session_mode: 'whatever' })).toBe(false);
    });
  });

  describe('isSkillBuilderModeActive', () => {
    it('is true only when the row is explicitly in skill-builder mode', () => {
      expect(isSkillBuilderModeActive({ session_mode: 'skill-builder' })).toBe(true);
      expect(isSkillBuilderModeActive({ session_mode: 'design' })).toBe(false);
      expect(isSkillBuilderModeActive({ session_mode: 'chat' })).toBe(false);
    });
  });

  describe('isSkillBuilderEligibleAgent', () => {
    it('is true for a regular dev agent (no role / sub / lead)', () => {
      expect(isSkillBuilderEligibleAgent({ role: 'sub' })).toBe(true);
      expect(isSkillBuilderEligibleAgent({ role: 'lead' })).toBe(true);
      expect(isSkillBuilderEligibleAgent({})).toBe(true);
    });

    it('is false for helper roles that get the wrong prompt/role', () => {
      expect(isSkillBuilderEligibleAgent({ role: 'docs' })).toBe(false);
      expect(isSkillBuilderEligibleAgent({ role: 'reviewer' })).toBe(false);
      expect(isSkillBuilderEligibleAgent({ role: 'skill-builder' })).toBe(false);
    });

    it('is false for a missing agent', () => {
      expect(isSkillBuilderEligibleAgent(null)).toBe(false);
      expect(isSkillBuilderEligibleAgent(undefined)).toBe(false);
    });
  });

  describe('removed isolated (VM) mode', () => {
    it('is not a session mode, and a stale row normalizes to chat', () => {
      expect(isSessionMode('isolated')).toBe(false);
      expect(normalizeSessionMode('isolated')).toBe('chat');
      expect(normalizeSessionMode('autopilot')).toBe('chat');
    });
  });

  describe('isShippingCompatibleSessionMode', () => {
    it('is true for chat (stale isolated and autopilot rows ship like chat)', () => {
      expect(isShippingCompatibleSessionMode('chat')).toBe(true);
      expect(isShippingCompatibleSessionMode('isolated')).toBe(true);
      expect(isShippingCompatibleSessionMode('autopilot')).toBe(true);
      expect(isShippingCompatibleSessionMode('design')).toBe(false);
      expect(isShippingCompatibleSessionMode('consult')).toBe(false);
      expect(isShippingCompatibleSessionMode('orchestrate')).toBe(false);
      expect(isShippingCompatibleSessionMode('hub')).toBe(false);
    });
  });

  describe('isConsultModeActive', () => {
    it('is true only for consult mode rows', () => {
      expect(isConsultModeActive({ session_mode: 'consult' })).toBe(true);
      expect(isConsultModeActive({ session_mode: 'chat' })).toBe(false);
      expect(isConsultModeActive({ session_mode: 'orchestrate' })).toBe(false);
    });
  });

  describe('isOrchestrateModeActive', () => {
    it('is true only for orchestrate mode rows', () => {
      expect(isOrchestrateModeActive({ session_mode: 'orchestrate' })).toBe(true);
      expect(isOrchestrateModeActive({ session_mode: 'consult' })).toBe(false);
      expect(isOrchestrateModeActive({ session_mode: null })).toBe(false);
    });
  });

  describe('orchestrateSpawnParentId', () => {
    it('returns the parent id only for an orchestrate session', () => {
      expect(orchestrateSpawnParentId({ id: 'parent', session_mode: 'orchestrate' })).toBe(
        'parent',
      );
      expect(orchestrateSpawnParentId({ id: 'parent', session_mode: 'consult' })).toBeNull();
      expect(
        orchestrateSpawnParentId({ id: 'parent', session_mode: 'scoping', epic_planning: 0 }),
      ).toBe('parent');
      expect(
        orchestrateSpawnParentId({ id: 'parent', session_mode: 'scoping', epic_planning: 1 }),
      ).toBeNull();
      expect(isEpicRunningSession({ session_mode: 'scoping', epic_planning: 0 })).toBe(true);
      expect(isEpicRunningSession({ session_mode: 'scoping', epic_planning: 1 })).toBe(false);
      expect(sessionHostsSpawnedWorkers({ session_mode: 'orchestrate' })).toBe(true);
      expect(sessionHostsSpawnedWorkers({ session_mode: 'scoping', epic_planning: 0 })).toBe(true);
      // A null or missing flag means planning was never turned off.
      expect(isEpicRunningSession({ session_mode: 'scoping', epic_planning: null })).toBe(false);
      expect(isEpicRunningSession({ session_mode: 'scoping' })).toBe(false);
      expect(sessionHostsSpawnedWorkers({ session_mode: 'scoping', epic_planning: null })).toBe(
        false,
      );
      expect(
        orchestrateSpawnParentId({ id: 'parent', session_mode: 'scoping', epic_planning: null }),
      ).toBeNull();
      expect(orchestrateSpawnParentId({ id: '  ', session_mode: 'orchestrate' })).toBeNull();
      expect(orchestrateSpawnParentId(null)).toBeNull();
    });
  });

  describe('isHubModeActive', () => {
    it('is true only for hub mode rows', () => {
      expect(isHubModeActive({ session_mode: 'hub' })).toBe(true);
      expect(isHubModeActive({ session_mode: 'consult' })).toBe(false);
    });
  });

  describe('isNonShippingSessionBehavior', () => {
    it('covers hub, consult, orchestrate, and legacy ask_mode', () => {
      expect(isNonShippingSessionBehavior({ session_mode: 'hub' })).toBe(true);
      expect(isNonShippingSessionBehavior({ session_mode: 'consult' })).toBe(true);
      expect(isNonShippingSessionBehavior({ session_mode: 'orchestrate' })).toBe(true);
      expect(isNonShippingSessionBehavior({ session_mode: 'chat', ask_mode: 1 })).toBe(true);
      expect(isNonShippingSessionBehavior({ session_mode: 'chat', ask_mode: 0 })).toBe(false);
    });
  });

  describe('defaultSessionModeForProject', () => {
    it('defaults workflow projects to consult and dev to chat', () => {
      expect(defaultSessionModeForProject({ mode: 'workflow' })).toBe('consult');
      expect(defaultSessionModeForProject({ mode: 'dev' })).toBe('chat');
      expect(defaultSessionModeForProject(null)).toBe('chat');
    });
  });

  describe('sessionHasUsableWorktree', () => {
    it('is true only for a non-empty worktree_path', () => {
      expect(sessionHasUsableWorktree({ worktree_path: '/tmp/wt' })).toBe(true);
    });

    it('is false for missing / null / blank worktree paths', () => {
      expect(sessionHasUsableWorktree({ worktree_path: null })).toBe(false);
      expect(sessionHasUsableWorktree({ worktree_path: '' })).toBe(false);
      expect(sessionHasUsableWorktree({ worktree_path: '   ' })).toBe(false);
      expect(sessionHasUsableWorktree({})).toBe(false);
      expect(sessionHasUsableWorktree(null)).toBe(false);
      expect(sessionHasUsableWorktree(undefined)).toBe(false);
    });
  });

  describe('resolveCliWorkspaceAccess', () => {
    const access = (
      session: { session_mode?: string | null; ask_mode?: number | null },
      opts: { workflowProject?: boolean; hasWorktree?: boolean } = {},
    ) =>
      resolveCliWorkspaceAccess({
        session,
        workflowProject: opts.workflowProject ?? false,
        hasWorktree: opts.hasWorktree ?? false,
      });

    it('never spawns a scoping session read-only, even with a stray ask_mode flag', () => {
      // Scoping sessions opened from notes / epics were inserted with ask_mode=1,
      // which put Claude in plan mode and blocked the board writes.
      expect(access({ session_mode: 'scoping', ask_mode: 1 }).readOnly).toBe(false);
      expect(access({ session_mode: 'scoping', ask_mode: 0 }).readOnly).toBe(false);
    });

    it('blocks code edits and git writes for scoping even when it has a worktree', () => {
      // A scoping session with a worktree (e.g. switched over from Build) used to
      // keep Edit/Write and started implementing a feature it was asked to scope.
      for (const hasWorktree of [false, true]) {
        expect(access({ session_mode: 'scoping' }, { hasWorktree })).toEqual({
          readOnly: false,
          blockCodeMutationTools: true,
          blockGitWrites: true,
        });
      }
    });

    it('lets a spike scoping session edit code in its own worktree only', () => {
      const spike = (hasWorktree: boolean) =>
        resolveCliWorkspaceAccess({
          session: { session_mode: 'scoping' },
          workflowProject: false,
          hasWorktree,
          spikeSession: true,
        });
      expect(spike(true)).toEqual({
        readOnly: false,
        blockCodeMutationTools: false,
        blockGitWrites: false,
      });
      expect(spike(false).blockCodeMutationTools).toBe(true);
    });

    it('keeps legacy ask_mode chat rows read-only', () => {
      expect(access({ session_mode: 'chat', ask_mode: 1 })).toEqual({
        readOnly: true,
        blockCodeMutationTools: false,
        blockGitWrites: false,
      });
    });

    it('lets Hub-only sessions write through Bash but not edit code', () => {
      for (const s of [
        { session_mode: 'consult', ask_mode: 1 },
        { session_mode: 'hub', ask_mode: 0 },
      ]) {
        expect(access(s)).toEqual({
          readOnly: false,
          blockCodeMutationTools: true,
          blockGitWrites: false,
        });
      }
      expect(access({ session_mode: 'chat', ask_mode: 1 }, { workflowProject: true })).toEqual({
        readOnly: false,
        blockCodeMutationTools: true,
        blockGitWrites: false,
      });
    });

    it('blocks native edits and every git write in Orchestrate, worktree or not', () => {
      for (const hasWorktree of [true, false]) {
        expect(access({ session_mode: 'orchestrate', ask_mode: 0 }, { hasWorktree })).toEqual({
          readOnly: false,
          blockCodeMutationTools: true,
          blockGitWrites: true,
        });
      }
    });

    it('leaves a plain build session fully writable', () => {
      expect(access({ session_mode: 'chat', ask_mode: 0 }, { hasWorktree: true })).toEqual({
        readOnly: false,
        blockCodeMutationTools: false,
        blockGitWrites: false,
      });
    });
  });
});

describe('epicModeDispatchError', () => {
  it('refuses an Epic mode session with no linked epic', () => {
    expect(epicModeDispatchError({ session_mode: 'scoping' })?.code).toBe('epic_required');
  });

  it('allows Epic mode once an epic is linked, and spike or spec-item sessions', () => {
    expect(epicModeDispatchError({ session_mode: 'scoping', linked_epic_id: 'e1' })).toBeNull();
    expect(
      epicModeDispatchError({ session_mode: 'scoping', linked_spec_item_id: 's1' }),
    ).toBeNull();
    expect(epicModeDispatchError({ session_mode: 'scoping', spike_card_id: 'c1' })).toBeNull();
  });

  it('ignores other modes and a missing session', () => {
    expect(epicModeDispatchError({ session_mode: 'chat' })).toBeNull();
    expect(epicModeDispatchError({ session_mode: 'orchestrate' })).toBeNull();
    expect(epicModeDispatchError(undefined)).toBeNull();
  });
});

describe('sessionModeChanged', () => {
  it('is false when the normalized mode and ask_mode match', () => {
    expect(sessionModeChanged({ session_mode: null }, { session_mode: 'chat' })).toBe(false);
    expect(sessionModeChanged({ session_mode: 'consult' }, { session_mode: 'consult' })).toBe(
      false,
    );
  });

  it('is true when the mode or ask_mode differs', () => {
    expect(sessionModeChanged({ session_mode: 'chat' }, { session_mode: 'consult' })).toBe(true);
    expect(
      sessionModeChanged(
        { session_mode: 'chat', ask_mode: 1 },
        { session_mode: 'chat', ask_mode: 0 },
      ),
    ).toBe(true);
  });
});

describe('buildSessionModeTurnNotice', () => {
  it('names the current mode and tells the agent to check it every turn', () => {
    const notice = buildSessionModeTurnNotice(turnModeSettings({ session_mode: 'consult' }));
    expect(notice).toContain('**Consult** mode (`consult`)');
    expect(notice).toContain('every turn');
  });

  it('reads unknown or missing modes as Chat', () => {
    expect(buildSessionModeTurnNotice(turnModeSettings({ session_mode: null }))).toContain(
      '**Chat** mode (`chat`)',
    );
  });

  it.each([
    ['manual', 'Build (`manual`)'],
    ['review', 'Build and Review (`review`)'],
    ['push', 'Build and Push (`push`)'],
    ['merge', 'Auto Merge (`merge`)'],
    [null, 'Build (`manual`)'],
  ])('states the automation level stored as %s', (level, text) => {
    const settings = turnModeSettings({ session_mode: 'chat', finalize_automation: level });
    const expected = `this session's Finalize automation level is ${text}.`;
    expect(buildSessionModeTurnNotice(settings)).toContain(expected);
    expect(buildSessionModeTurnTag(settings)).toContain(expected);
  });

  it('leaves the level out when it is not known, instead of claiming manual', () => {
    const tag = buildSessionModeTurnTag({ session_mode: 'chat', finalize_automation: undefined });
    expect(tag).toContain('Chat mode (`chat`)');
    expect(tag).not.toContain('automation level');
  });
});

describe('a mode change resets the CLI conversation', () => {
  async function sessionWithConversation(mode = 'chat'): Promise<string> {
    await import('./test/setup.js');
    const { getStmts } = await import('./db.js');
    const stmts = getStmts();
    const id = `mode-reset-${Math.random().toString(36).slice(2)}`;
    stmts.createSession.run(id, 'agent-x', 'S', 'codex-cli', 'auto', 0, 0, 1);
    stmts.updateSessionMode.run(mode, id);
    stmts.updateSessionEngineSessionId.run('thread-1', id);
    return id;
  }

  it('drops the conversation id and flags the reset when the mode changes', async () => {
    const id = await sessionWithConversation();
    const { getStmts } = await import('./db.js');
    getStmts().updateSessionMode.run('consult', id);
    expect(getStmts().getSession.get(id)).toMatchObject({
      session_mode: 'consult',
      engine_session_id: null,
      conversation_reset_pending: 1,
    });
  });

  it('flags no reset for a session with no conversation yet', async () => {
    await import('./test/setup.js');
    const { getStmts } = await import('./db.js');
    const stmts = getStmts();
    const id = `mode-reset-new-${Math.random().toString(36).slice(2)}`;
    stmts.createSession.run(id, 'agent-x', 'S', 'codex-cli', 'auto', 0, 0, 1);
    stmts.updateSessionMode.run('orchestrate', id);
    expect(stmts.getSession.get(id)).toMatchObject({ conversation_reset_pending: 0 });
  });

  it('counts each switch, and clears only the count a desktop turn delivered', async () => {
    const id = await sessionWithConversation();
    const { getStmts } = await import('./db.js');
    const stmts = getStmts();
    stmts.updateSessionMode.run('consult', id);
    // The turn that will deliver this reset reads 1; the user switches again.
    stmts.updateSessionEngineSessionId.run('thread-2', id);
    stmts.updateSessionMode.run('chat', id);
    stmts.clearSessionConversationResetPending.run(id, 1);
    expect(stmts.getSession.get(id)).toMatchObject({ conversation_reset_pending: 2 });
    stmts.clearSessionConversationResetPending.run(id, 2);
    expect(stmts.getSession.get(id)).toMatchObject({ conversation_reset_pending: 0 });
  });

  it('drops a SideBar fork source with the conversation', async () => {
    const id = await sessionWithConversation();
    const { getDb, getStmts } = await import('./db.js');
    getDb()
      .prepare('UPDATE sessions SET fork_from_engine_session_id = ? WHERE id = ?')
      .run('parent-thread', id);
    getStmts().updateSessionMode.run('consult', id);
    expect(getStmts().getSession.get(id)).toMatchObject({
      engine_session_id: null,
      fork_from_engine_session_id: null,
    });
  });

  it('keeps the conversation when the same mode is written again', async () => {
    const id = await sessionWithConversation('consult');
    const { getStmts } = await import('./db.js');
    getStmts().updateSessionMode.run('consult', id);
    expect(getStmts().getSession.get(id)).toMatchObject({
      engine_session_id: 'thread-1',
      conversation_reset_pending: 0,
    });
  });
});
