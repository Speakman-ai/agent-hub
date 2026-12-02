import { describe, expect, it } from 'vitest';
import { orchestrateComposerCopy } from '@shared/utils/orchestrateComposer';
import { desktopRunComposerBlock } from '@shared/utils/desktopRunSession';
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

  it('shows why the composer is off when the session machine is offline', () => {
    const reason = desktopRunComposerBlock({
      runner_kind: 'desktop',
      runner_machine_id: 'mac-1',
      runner_machine_name: 'Alice Mac',
      runner_online: false,
    });
    expect(composerPlaceholderText({ disabled: true, disabledReason: reason })).toBe(
      'Offline: Alice Mac is not connected',
    );
    expect(
      composerPlaceholderText({
        disabledReason: desktopRunComposerBlock({
          runner_kind: 'desktop',
          runner_machine_id: 'mac-1',
          runner_online: true,
        }),
      }),
    ).toBe('Message...');
  });
});
