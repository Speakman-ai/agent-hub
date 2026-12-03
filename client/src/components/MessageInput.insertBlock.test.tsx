import { describe, it, expect, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { createRef } from 'react';
import MessageInput from './MessageInput';

const baseProps = {
  onSend: vi.fn(),
  onCancel: () => {},
  disabled: false,
  isProcessing: false,
  agentColor: '#4F46E5',
  skills: [],
  askMode: false,
};

describe('MessageInput insertBlock (Code mode selections)', () => {
  it('inserts a block at the caret, focuses the composer and does not send', async () => {
    const ref = createRef<any>();
    render(<MessageInput {...baseProps} ref={ref} />);
    const ta = screen.getByRole('textbox') as HTMLTextAreaElement;
    act(() => {
      ta.focus();
    });
    let ok = false;
    await act(async () => {
      ok = ref.current.insertBlock('`a.ts` line 1:\n```ts\nx\n```\n');
      await new Promise((r) => requestAnimationFrame(() => r(null)));
    });
    expect(ok).toBe(true);
    expect(ta.value).toBe('`a.ts` line 1:\n```ts\nx\n```\n');
    expect(document.activeElement).toBe(ta);
    expect(baseProps.onSend).not.toHaveBeenCalled();
  });

  it('keeps existing text and adds the block after it', async () => {
    const ref = createRef<any>();
    render(<MessageInput {...baseProps} ref={ref} />);
    await act(async () => {
      ref.current.insertBlock('first\n');
    });
    const ta = screen.getByRole('textbox') as HTMLTextAreaElement;
    ta.setSelectionRange(ta.value.length, ta.value.length);
    await act(async () => {
      ref.current.insertBlock('second\n');
    });
    expect(ta.value).toBe('first\n\nsecond\n');
  });
});
