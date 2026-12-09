import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

vi.mock('../utils/api', () => ({
  api: {
    hubChat: { searchRefs: vi.fn(), resolveRefs: vi.fn() },
    getProjectRules: vi.fn(),
    listPersonalRules: vi.fn(),
  },
}));

import MessageInput from './MessageInput';
import { api } from '../utils/api';

const mocked = api as unknown as Record<string, ReturnType<typeof vi.fn>> & {
  hubChat: Record<string, ReturnType<typeof vi.fn>>;
};

const baseProps = {
  onCancel: () => {},
  disabled: false,
  isProcessing: false,
  agentColor: '#4F46E5',
  skills: [],
  askMode: false,
};

function rule(name: string, description: string | null, alwaysApply = false) {
  return {
    name,
    source: 'agent-hub',
    path: `.agent-hub/rules/${name}.md`,
    description,
    globs: [],
    alwaysApply,
    mode: alwaysApply ? 'always' : 'manual',
    bytes: 1,
    parseError: null,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocked.hubChat.searchRefs.mockResolvedValue({ suggestions: [] });
  mocked.getProjectRules.mockResolvedValue({
    rules: [rule('style/react', 'React conventions'), rule('always-on', null, true)],
  });
  mocked.listPersonalRules.mockResolvedValue({
    rules: [
      {
        id: 'p1',
        projectId: null,
        name: 'terse',
        description: 'Short commit messages',
        globs: [],
        alwaysApply: false,
        mode: 'agent',
        body: 'x',
        enabled: true,
        createdAt: '',
        updatedAt: '',
      },
    ],
  });
});

function type(el: HTMLTextAreaElement, value: string) {
  fireEvent.change(el, { target: { value, selectionStart: value.length } } as any);
}

describe('session composer @rule mentions', () => {
  it('suggests committed and personal rules with descriptions and sends the picked one as a token', async () => {
    const onSend = vi.fn();
    render(
      <MessageInput {...baseProps} onSend={onSend} rulesProjectId="web-a" rulesSessionId="s1" />,
    );
    await waitFor(() => expect(mocked.getProjectRules).toHaveBeenCalledWith('web-a', 's1'));
    expect(mocked.listPersonalRules).toHaveBeenCalledWith('web-a');
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;

    type(textarea, 'Fix it @');
    const popup = await screen.findByTestId('mention-popup');
    expect(popup.textContent).toContain('style/react');
    expect(popup.textContent).toContain('React conventions');
    expect(popup.textContent).toContain('personal:terse');
    expect(popup.textContent).toContain('Short commit messages');
    expect(popup.textContent).not.toContain('always-on');

    type(textarea, 'Fix it @sty');
    await waitFor(() =>
      expect(screen.getByTestId('mention-popup').querySelectorAll('[data-rule]')).toHaveLength(1),
    );
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();
    await waitFor(() => expect(textarea.value).toBe('Fix it @style/react '));
    expect(screen.queryByTestId('mention-popup')).toBeNull();

    type(textarea, 'Fix it @style/react now');
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0][0]).toBe('Fix it @[style\\/react](rule:style/react) now');
    expect(mocked.hubChat.searchRefs).not.toHaveBeenCalled();
  });

  it('picks a personal rule by mouse', async () => {
    const onSend = vi.fn();
    render(<MessageInput {...baseProps} onSend={onSend} rulesProjectId="web-b" />);
    await waitFor(() => expect(mocked.getProjectRules).toHaveBeenCalledWith('web-b', null));
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    type(textarea, '@commit');
    const row = await waitFor(() => {
      const el = screen.getByTestId('mention-popup').querySelector('[data-rule="personal:terse"]');
      expect(el).toBeTruthy();
      return el as HTMLElement;
    });
    fireEvent.mouseDown(row);
    await waitFor(() => expect(textarea.value).toBe('@personal:terse '));
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSend.mock.calls[0][0]).toBe('@[personal\\:terse](rule:personal:terse)');
  });

  it('opens no @ popup without rules or agents', async () => {
    mocked.getProjectRules.mockResolvedValue({ rules: [] });
    mocked.listPersonalRules.mockResolvedValue({ rules: [] });
    render(<MessageInput {...baseProps} onSend={vi.fn()} rulesProjectId="web-c" />);
    await waitFor(() => expect(mocked.listPersonalRules).toHaveBeenCalled());
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    type(textarea, 'hi @');
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId('mention-popup')).toBeNull();
  });

  it('reloads the rules when @ opens again after a failed load', async () => {
    mocked.getProjectRules.mockRejectedValueOnce(new Error('offline'));
    render(<MessageInput {...baseProps} onSend={vi.fn()} rulesProjectId="web-d" />);
    await waitFor(() => expect(mocked.getProjectRules).toHaveBeenCalledTimes(1));
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    type(textarea, 'hi @sty');
    await waitFor(() => expect(mocked.getProjectRules).toHaveBeenCalledTimes(2));
    const popup = await screen.findByTestId('mention-popup');
    expect(popup.textContent).toContain('style/react');
  });

  it('reloads the rules for a new @ after a pick and after a send', async () => {
    const now = vi.spyOn(Date, 'now');
    let t = 1_000_000;
    now.mockImplementation(() => t);
    try {
      const onSend = vi.fn();
      render(<MessageInput {...baseProps} onSend={onSend} rulesProjectId="web-e" />);
      await waitFor(() => expect(mocked.getProjectRules).toHaveBeenCalledTimes(1));
      const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;

      type(textarea, 'a @sty');
      fireEvent.keyDown(await screen.findByRole('textbox'), { key: 'Enter' });
      await waitFor(() => expect(textarea.value).toBe('a @style/react '));

      // A rule added since, and the cached list has expired.
      mocked.getProjectRules.mockResolvedValue({
        rules: [rule('style/react', 'React conventions'), rule('fresh', 'Added later')],
      });
      t += 20_000;
      type(textarea, 'a @style/react @fr');
      await waitFor(() =>
        expect(screen.getByTestId('mention-popup').textContent).toContain('Added later'),
      );
      const calls = mocked.getProjectRules.mock.calls.length;

      type(textarea, 'a @style/react done');
      fireEvent.keyDown(textarea, { key: 'Enter' });
      expect(onSend).toHaveBeenCalledTimes(1);
      t += 20_000;
      type(textarea, '@');
      await waitFor(() => expect(mocked.getProjectRules.mock.calls.length).toBe(calls + 1));
    } finally {
      now.mockRestore();
    }
  });

  it('picks and sends a rule whose name has spaces', async () => {
    mocked.getProjectRules.mockResolvedValue({ rules: [rule('release notes', 'Changelog')] });
    mocked.listPersonalRules.mockResolvedValue({ rules: [] });
    const onSend = vi.fn();
    render(<MessageInput {...baseProps} onSend={onSend} rulesProjectId="web-f" />);
    await waitFor(() => expect(mocked.getProjectRules).toHaveBeenCalled());
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    type(textarea, 'Ship @rel');
    await screen.findByTestId('mention-popup');
    fireEvent.keyDown(textarea, { key: 'Enter' });
    await waitFor(() => expect(textarea.value).toBe('Ship @release notes '));
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSend.mock.calls[0][0]).toBe('Ship @[release notes](rule:release%20notes)');
  });
});
