import { describe, expect, it } from 'vitest';
import { orchestrateComposerCopy } from '@shared/utils/orchestrateComposer';
import { desktopRunComposerState } from '@shared/utils/desktopRunSession';
import { composerPlaceholderText } from './composerPlaceholder';

describe('composerPlaceholderText', () => {
  it('shows the Orchestrate placeholder instead of the Consult one', () => {
    const copy = orchestrateComposerCopy('orchestrate');
    expect(
      composerPlaceholderText({ consultMode: true, composerPlaceholder: copy?.placeholder }),
    ).toBe('Plan the work, then start a session…');
  });

  it('falls back to Consult and plain copy', () => {
    expect(composerPlaceholderText({ consultMode: true })).toBe('Consult on Agent Hub…');
    expect(composerPlaceholderText({})).toBe('Message...');
    expect(composerPlaceholderText({ disabled: true, composerPlaceholder: 'x' })).toBe(
      'Waiting...',
    );
  });

  const desktop = {
    owner_user_id: 'alice',
    runner_kind: 'desktop',
    runner_machine_id: 'mac-1',
    runner_machine_name: 'Alice Mac',
    runner_online: true,
  };

  it('keeps the normal placeholder for the owner on the phone, online or offline', () => {
    for (const runner_online of [true, false]) {
      const state = desktopRunComposerState(
        { ...desktop, runner_online },
        { clientMachineId: null, viewerUserId: 'alice' },
      );
      expect(composerPlaceholderText({ disabledReason: state.block })).toBe('Message...');
    }
  });

  it('says why another org member cannot send', () => {
    const state = desktopRunComposerState(desktop, { clientMachineId: null, viewerUserId: 'bob' });
    expect(composerPlaceholderText({ disabled: true, disabledReason: state.block })).toBe(
      'Runs on Alice Mac. Only its owner can send it messages.',
    );
  });
});
