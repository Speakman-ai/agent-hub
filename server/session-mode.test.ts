import { describe, it, expect } from 'vitest';
import {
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
  isIsolatedModeActive,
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
      'isolated',
      'autopilot',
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
      expect(isSessionMode('isolated')).toBe(true);
      expect(isSessionMode('autopilot')).toBe(true);
    });

    it('rejects unknown strings and non-strings', () => {
      expect(isSessionMode('build')).toBe(false);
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

  describe('isIsolatedModeActive', () => {
    it('is true only for isolated mode rows', () => {
      expect(isIsolatedModeActive({ session_mode: 'isolated' })).toBe(true);
      expect(isIsolatedModeActive({ session_mode: 'chat' })).toBe(false);
      expect(isIsolatedModeActive({ session_mode: null })).toBe(false);
    });
  });

  describe('isShippingCompatibleSessionMode', () => {
    it('is true for chat, isolated, and autopilot only', () => {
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
