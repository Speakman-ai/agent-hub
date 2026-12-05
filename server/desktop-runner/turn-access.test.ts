import { describe, expect, it } from 'vitest';
import {
  desktopRunManagerRefusal,
  desktopRunModeChangeRefusal,
  desktopTurnAccess,
} from './turn-access.js';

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
  it('allows Epic mode, Skill Builder, Consult, Orchestrate, ask mode and chat', () => {
    for (const mode of ['scoping', 'skill-builder', 'consult', 'chat', 'orchestrate']) {
      expect(refusal(mode), mode).toBeNull();
    }
    expect(refusal(undefined, { askMode: true })).toBeNull();
  });

  it('refuses Design with the mode named', () => {
    expect(refusal('design')).toMatch(/^Design is not available yet/);
  });

  it('allows Epic mode coming back with planning off (the epic manager)', () => {
    expect(refusal('scoping', { existing: { ...chat, epic_planning: 0 } })).toBeNull();
  });

  it('refuses Orchestrate and the manager on a connected app without turn-access', () => {
    expect(refusal('orchestrate', { supports: false })).toMatch(/^Update the Agent Hub/);
    expect(
      refusal('scoping', { existing: { ...chat, epic_planning: 0 }, supports: false }),
    ).toMatch(/^Update the Agent Hub/);
    expect(desktopRunManagerRefusal(false)).toMatch(/^Update the Agent Hub/);
    expect(desktopRunManagerRefusal(true)).toBeNull();
    expect(desktopRunManagerRefusal(null)).toBeNull();
  });

  it('carries the Hub read-only git guard and edit block to Orchestrate and manager turns', () => {
    for (const session of [
      { session_mode: 'orchestrate' },
      { session_mode: 'scoping', epic_planning: 0 },
    ]) {
      expect(
        desktopTurnAccess({ session, workflowProject: false, hasWorktree: true }),
      ).toMatchObject({ blockCodeMutationTools: true, blockGitWrites: true });
    }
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

describe('mode switches on an app without turn-mode', () => {
  const change = (nextMode: string | undefined, askMode?: boolean) =>
    desktopRunModeChangeRefusal({
      existing: chat,
      nextMode,
      askMode,
      workflowProject: false,
      runnerSupportsTurnAccess: true,
      runnerSupportsTurnMode: false,
    });

  it('refuses a switch to another mode, and ask mode', () => {
    expect(change('skill-builder')).toMatch(/to switch modes/);
    expect(change(undefined, true)).toMatch(/to switch modes/);
  });

  it('accepts the current mode again', () => {
    expect(change('chat')).toBeNull();
    expect(change(undefined, false)).toBeNull();
  });

  it('allows the switch while the machine is offline; the next turn checks again', () => {
    expect(
      desktopRunModeChangeRefusal({
        existing: chat,
        nextMode: 'skill-builder',
        workflowProject: false,
        runnerSupportsTurnAccess: null,
        runnerSupportsTurnMode: null,
      }),
    ).toBeNull();
  });
});
