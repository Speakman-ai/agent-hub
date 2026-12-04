import { describe, expect, it } from 'vitest';
import { desktopRunModeChangeRefusal, desktopTurnAccess } from './turn-access.js';

const chat: { session_mode: string; ask_mode: number; epic_planning: number | null } = {
  session_mode: 'chat',
  ask_mode: 0,
  epic_planning: null,
};

function refusal(
  nextMode: string | undefined,
  opts: { askMode?: boolean; existing?: typeof chat; supports?: boolean | null } = {},
) {
  return desktopRunModeChangeRefusal({
    existing: opts.existing ?? chat,
    nextMode,
    askMode: opts.askMode,
    workflowProject: false,
    runnerSupportsTurnAccess: opts.supports === undefined ? true : opts.supports,
  });
}

describe('desktop-run turn access', () => {
  const access = (session: { session_mode?: string; ask_mode?: number }) =>
    desktopTurnAccess({ session, workflowProject: false, hasWorktree: true });

  it('leaves chat and Skill Builder turns unrestricted', () => {
    expect(access({ session_mode: 'chat' })).toBeNull();
    expect(access({ session_mode: 'skill-builder' })).toBeNull();
  });

  it('runs ask mode read-only with git writes blocked', () => {
    expect(access({ session_mode: 'chat', ask_mode: 1 })).toEqual({
      readOnly: true,
      blockCodeMutationTools: false,
      blockGitWrites: true,
    });
  });

  it('blocks edits and git writes for Consult and Epic mode planning', () => {
    const blocked = { readOnly: false, blockCodeMutationTools: true, blockGitWrites: true };
    expect(access({ session_mode: 'consult' })).toEqual(blocked);
    expect(access({ session_mode: 'scoping' })).toEqual(blocked);
  });

  it('lets a spike Epic mode session edit code, as on the Hub', () => {
    expect(
      desktopTurnAccess({
        session: { session_mode: 'scoping' },
        workflowProject: false,
        hasWorktree: true,
        spikeSession: true,
      }),
    ).toBeNull();
  });
});

describe('desktop-run mode changes', () => {
  it('allows Epic mode, Skill Builder, Consult, ask mode and chat', () => {
    for (const mode of ['scoping', 'skill-builder', 'consult', 'chat']) {
      expect(refusal(mode), mode).toBeNull();
    }
    expect(refusal(undefined, { askMode: true })).toBeNull();
  });

  it('refuses Orchestrate and Design with the mode named', () => {
    expect(refusal('orchestrate')).toBe(
      'Orchestrate is not available yet on sessions that run on a machine.',
    );
    expect(refusal('design')).toMatch(/^Design is not available yet/);
  });

  it('refuses Epic mode coming back with planning off', () => {
    expect(refusal('scoping', { existing: { ...chat, epic_planning: 0 } })).toMatch(
      /^Starting the epic from Epic mode is not available yet/,
    );
  });

  it('refuses restricted modes on a connected app without turn-access', () => {
    expect(refusal('scoping', { supports: false })).toMatch(/^Update the Agent Hub desktop app/);
    expect(refusal(undefined, { askMode: true, supports: false })).toMatch(/^Update/);
    expect(refusal('skill-builder', { supports: false })).toBeNull();
    // Offline: the turn checks again when it is sent.
    expect(refusal('scoping', { supports: null })).toBeNull();
  });

  it('accepts patches that change neither mode nor ask mode', () => {
    expect(refusal(undefined)).toBeNull();
  });
});
