import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import MessageInput from './MessageInput';
import { desktopRunComposerBlock } from '@shared/utils/desktopRunSession';

const baseProps = {
  onCancel: () => {},
  disabled: false,
  isProcessing: false,
  queueLength: 0,
  agentColor: '#4F46E5',
  skills: [],
};

describe('MessageInput disabledReason', () => {
  it('disables the composer and says why when the session machine is offline', () => {
    const onSend = vi.fn();
    const reason = desktopRunComposerBlock(
      {
        runner_kind: 'desktop',
        runner_machine_id: 'mac-1',
        runner_machine_name: 'Alice Mac',
        runner_online: false,
      },
      'mac-1',
    );
    render(<MessageInput {...baseProps} onSend={onSend} disabledReason={reason} />);
    expect(screen.getByTestId('composer-disabled-reason').textContent).toBe(
      'Offline: Alice Mac is not connected',
    );
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(textarea.disabled).toBe(true);
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();
  });

  it('keeps the composer usable while the machine is connected', () => {
    render(
      <MessageInput
        {...baseProps}
        onSend={() => {}}
        disabledReason={desktopRunComposerBlock(
          {
            runner_kind: 'desktop',
            runner_machine_id: 'mac-1',
            runner_online: true,
          },
          'mac-1',
        )}
      />,
    );
    expect(screen.queryByTestId('composer-disabled-reason')).toBeNull();
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).disabled).toBe(false);
  });

  it.each([
    ['a plain browser', null],
    ['Electron on another machine', 'mac-2'],
  ])('locks the composer in %s and names the owning machine', (_label, machineId) => {
    const onSend = vi.fn();
    const reason = desktopRunComposerBlock(
      {
        runner_kind: 'desktop',
        runner_machine_id: 'mac-1',
        runner_machine_name: 'Alice Mac',
        runner_online: true,
      },
      machineId,
    );
    render(<MessageInput {...baseProps} onSend={onSend} disabledReason={reason} />);
    expect(screen.getByTestId('composer-disabled-reason').textContent).toBe(
      'Runs on Alice Mac. Send messages from the desktop app there.',
    );
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(textarea.disabled).toBe(true);
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();
  });

  it('stays locked mid-turn when the machine goes offline', () => {
    render(
      <MessageInput
        {...baseProps}
        onSend={() => {}}
        isProcessing={true}
        disabledReason="Offline: Alice Mac is not connected"
      />,
    );
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).disabled).toBe(true);
  });
});
