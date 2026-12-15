import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import ChatMessage from './ChatMessage';

describe('ChatMessage generic system notice', () => {
  it('renders a turn-error notice as markdown, not one raw run-on line', () => {
    const content =
      '**Turn ended in an error.** This error is not auto-retryable.\n\n> API Error: 400 bad\n\nSend a message to continue the work.';
    const { container } = render(
      <ChatMessage
        message={{
          id: 'sys-1',
          role: 'system',
          content,
          metadata: JSON.stringify({ kind: 'turn_error_halt', retries: 0 }),
          created_at: new Date().toISOString(),
        }}
        agentColor="#6366f1"
      />,
    );
    const notice = screen.getByTestId('system-notice');
    expect(notice.querySelector('strong')?.textContent).toBe('Turn ended in an error.');
    expect(notice.querySelector('blockquote')?.textContent).toContain('API Error: 400 bad');
    expect(container.textContent).not.toContain('**');
  });
});
