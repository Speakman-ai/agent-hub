import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import MessageInput from './MessageInput';
import SuggestedReplies from './SuggestedReplies';

afterEach(cleanup);

const baseProps = {
  onCancel: () => {},
  disabled: false,
  isProcessing: false,
  queueLength: 0,
  agentColor: '#4F46E5',
  skills: [],
  draftKey: 'hub',
};

const REPLIES = ['Yes', 'No', 'Not now'];

describe('SuggestedReplies', () => {
  it('renders one chip per reply and reports the tapped one', () => {
    const onPick = vi.fn();
    render(<SuggestedReplies replies={REPLIES} onPick={onPick} />);
    const chips = screen.getAllByTestId('suggested-reply');
    expect(chips.map((c) => c.textContent)).toEqual(REPLIES);
    fireEvent.click(chips[2]);
    expect(onPick).toHaveBeenCalledWith('Not now');
  });

  it('renders nothing with no replies', () => {
    render(<SuggestedReplies replies={[]} onPick={() => {}} />);
    expect(screen.queryByTestId('suggested-replies')).toBeNull();
  });
});

describe('MessageInput suggested replies', () => {
  it('sends the tapped chip as a normal user message', () => {
    const onSend = vi.fn();
    render(
      <MessageInput
        {...baseProps}
        onSend={onSend}
        suggestedReplies={REPLIES}
        suggestedRepliesKey="m1"
      />,
    );
    fireEvent.click(screen.getByText('Yes'));
    expect(onSend).toHaveBeenCalledWith('Yes', [], {});
  });

  it('hides the chips once the user types and brings them back when cleared', () => {
    render(
      <MessageInput
        {...baseProps}
        onSend={vi.fn()}
        suggestedReplies={REPLIES}
        suggestedRepliesKey="m1"
      />,
    );
    const box = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: 'Actually', selectionStart: 8 } });
    expect(screen.queryByTestId('suggested-replies')).toBeNull();
    fireEvent.change(box, { target: { value: '', selectionStart: 0 } });
    expect(screen.getByTestId('suggested-replies')).toBeTruthy();
  });

  it('shows no chips while a turn is running or the composer is disabled', () => {
    const { rerender } = render(
      <MessageInput
        {...baseProps}
        onSend={vi.fn()}
        suggestedReplies={REPLIES}
        suggestedRepliesKey="m1"
        isProcessing
      />,
    );
    expect(screen.queryByTestId('suggested-replies')).toBeNull();
    rerender(
      <MessageInput
        {...baseProps}
        onSend={vi.fn()}
        suggestedReplies={REPLIES}
        suggestedRepliesKey="m1"
        disabled
      />,
    );
    expect(screen.queryByTestId('suggested-replies')).toBeNull();
  });

  it('sends once when a chip is tapped twice before the server echoes it', () => {
    const onSend = vi.fn(() => true);
    render(
      <MessageInput
        {...baseProps}
        onSend={onSend}
        suggestedReplies={REPLIES}
        suggestedRepliesKey="m1"
      />,
    );
    fireEvent.click(screen.getByText('Yes'));
    expect(screen.queryByTestId('suggested-replies')).toBeNull();
    expect(screen.queryByText('No')).toBeNull();
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it('dismisses the chips on an ordinary typed send too', () => {
    const onSend = vi.fn(() => true);
    render(
      <MessageInput
        {...baseProps}
        onSend={onSend}
        suggestedReplies={REPLIES}
        suggestedRepliesKey="m1"
      />,
    );
    const box = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: 'Maybe later', selectionStart: 11 } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('Maybe later', [], { interrupt: false });
    expect(screen.queryByTestId('suggested-replies')).toBeNull();
  });

  it('brings the chips back when the send did not leave the client', async () => {
    const onSend = vi.fn(() => Promise.resolve(false));
    render(
      <MessageInput
        {...baseProps}
        onSend={onSend}
        suggestedReplies={REPLIES}
        suggestedRepliesKey="m1"
      />,
    );
    fireEvent.click(screen.getByText('Yes'));
    expect(screen.queryByTestId('suggested-replies')).toBeNull();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(screen.getByTestId('suggested-replies')).toBeTruthy();
  });

  it('shows the chips of the next assistant question', () => {
    const props = { ...baseProps, onSend: vi.fn(() => true), suggestedReplies: REPLIES };
    const { rerender } = render(<MessageInput {...props} suggestedRepliesKey="m1" />);
    fireEvent.click(screen.getByText('Yes'));
    rerender(<MessageInput {...props} suggestedRepliesKey="m2" />);
    expect(screen.getByTestId('suggested-replies')).toBeTruthy();
  });
});
