import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import SessionTerminalUnavailable from './SessionTerminalUnavailable';
import { desktopRunMachineBoundReason } from '@shared/utils/desktopRunSession';

const session = {
  runner_kind: 'desktop',
  runner_machine_id: 'mac-1',
  runner_machine_name: 'Alice Mac',
};

describe('SessionTerminalUnavailable', () => {
  it('names the machine the terminal opens on, instead of connecting', () => {
    const onClose = vi.fn();
    render(
      <SessionTerminalUnavailable
        reason={desktopRunMachineBoundReason(session, null)!}
        onClose={onClose}
      />,
    );
    expect(screen.getByText('Opens on Alice Mac')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Close terminal pane'));
    expect(onClose).toHaveBeenCalled();
  });
});
