import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import MessageInput from './MessageInput';
import { desktopRunComposerState } from '@shared/utils/desktopRunSession';

const baseProps = {
  onCancel: () => {},
  disabled: false,
  isProcessing: false,
  queueLength: 0,
  agentColor: '#4F46E5',
  skills: [],
};

const session = {
  owner_user_id: 'alice',
  runner_kind: 'desktop',
  runner_machine_id: 'mac-1',
  runner_machine_name: 'Alice Mac',
  runner_online: true,
};

function renderFor(
  s: typeof session,
  viewer: { clientMachineId: string | null; viewerUserId: string | null },
  onSend = vi.fn(),
) {
  const state = desktopRunComposerState(s, viewer);
  render(
    <MessageInput
      {...baseProps}
      onSend={onSend}
      disabledReason={state.block}
      statusNote={state.note}
    />,
  );
  return onSend;
}

describe('MessageInput on a desktop-run session', () => {
  it.each([
    ['the desktop app on that machine', 'mac-1'],
    ['the desktop app on another machine', 'mac-2'],
    ['a plain browser', null],
  ])('lets the owner send from %s, naming the machine under the composer', (_label, m) => {
    const onSend = renderFor(session, { clientMachineId: m, viewerUserId: 'alice' });
    expect(screen.queryByTestId('composer-disabled-reason')).toBeNull();
    expect(screen.getByTestId('composer-status-note').textContent).toBe('Runs on Alice Mac');
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(textarea.disabled).toBe(false);
    fireEvent.change(textarea, { target: { value: 'hello' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSend).toHaveBeenCalled();
  });

  it('keeps the composer open while the machine is offline and says the message will wait', () => {
    renderFor(
      { ...session, runner_online: false },
      { clientMachineId: null, viewerUserId: 'alice' },
    );
    expect(screen.getByTestId('composer-status-note').textContent).toBe(
      'Alice Mac is offline. Your message will be sent when it reconnects.',
    );
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).disabled).toBe(false);
  });

  it('keeps it read-only for another org member, with the reason', () => {
    const onSend = renderFor(session, { clientMachineId: 'mac-1', viewerUserId: 'bob' });
    expect(screen.getByTestId('composer-disabled-reason').textContent).toBe(
      'Runs on Alice Mac. Only its owner can send it messages.',
    );
    expect(screen.queryByTestId('composer-status-note')).toBeNull();
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(textarea.disabled).toBe(true);
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();
  });

  it('stays locked mid-turn when a reason says nothing can be sent', () => {
    render(
      <MessageInput
        {...baseProps}
        onSend={() => {}}
        isProcessing={true}
        disabledReason="Runs on Alice Mac. Only its owner can send it messages."
      />,
    );
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).disabled).toBe(true);
  });
});
