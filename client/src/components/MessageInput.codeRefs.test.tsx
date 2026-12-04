import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, render, screen, fireEvent, waitFor } from '@testing-library/react';

vi.mock('../utils/api', () => ({
  api: { hubChat: { searchRefs: vi.fn(), resolveRefs: vi.fn() } },
}));

import MessageInput from './MessageInput';
import ChatMessage from './ChatMessage';
import HubPanelShell from './HubPanelShell';
import { api } from '../utils/api';
import type { RefSearchResult } from '../utils/codeRefs';

const chat = (api as unknown as { hubChat: Record<string, ReturnType<typeof vi.fn>> }).hubChat;

const FILE = { kind: 'file' as const, name: 'render.ts', path: 'src/render.ts' };
const SYMBOL = {
  kind: 'symbol' as const,
  name: 'renderView',
  path: 'src/view.ts',
  container: 'Widget',
  symbolKind: 'Function',
  startLine: 120,
  endLine: 164,
};

const baseProps = {
  onCancel: () => {},
  disabled: false,
  isProcessing: false,
  agentColor: '#4F46E5',
  skills: [],
  askMode: false,
};

const AGENTS = [
  { id: 'a1', name: 'Reviewer' },
  { id: 'a2', name: 'Renderer' },
];

function installApi(result: Partial<RefSearchResult> = {}) {
  const searchRefs = vi.fn(async () => ({
    items: [FILE, SYMBOL],
    active: { path: 'src/a.ts', selection: { startLine: 10, endLine: 12 } },
    symbols: true,
    ...result,
  }));
  const activeEditorRef = vi.fn(async () => ({
    items: [],
    active: { path: 'src/a.ts', selection: { startLine: 11, endLine: 14 } },
    symbols: false,
  }));
  window.electronAPI = {
    codeMode: {
      openFile: vi.fn(async () => ({ ok: true })),
      onInsertIntoComposer: () => () => {},
      searchRefs,
      activeEditorRef,
    },
  } as never;
  return { searchRefs, activeEditorRef };
}

function type(el: HTMLTextAreaElement, value: string) {
  fireEvent.change(el, { target: { value, selectionStart: value.length } } as never);
}

function pickOption(key: string) {
  const row = document.querySelector(`[data-option="${key}"]`);
  if (!row) throw new Error(`no option ${key}`);
  fireEvent.mouseDown(row);
}

beforeEach(() => {
  vi.clearAllMocks();
  chat.searchRefs.mockResolvedValue({ suggestions: [] });
  chat.resolveRefs.mockResolvedValue({ refs: [] });
});

afterEach(() => {
  cleanup();
  delete window.electronAPI;
});

describe('composer @ references in Code mode', () => {
  it('searches the editor and sends a picked file as its path', async () => {
    const { searchRefs } = installApi();
    const onSend = vi.fn();
    render(<MessageInput {...baseProps} onSend={onSend} />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;

    type(textarea, 'Look at @ren');
    await waitFor(() => expect(screen.getByTestId('code-ref-popup')).toBeTruthy());
    expect(searchRefs).toHaveBeenCalledWith({ query: 'ren', kind: 'all' });
    expect(screen.getByText('Files')).toBeTruthy();
    expect(screen.getByText('Symbols')).toBeTruthy();

    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();
    await waitFor(() => expect(textarea.value).toBe('Look at @render.ts '));

    type(textarea, 'Look at @render.ts please');
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSend.mock.calls[0][0]).toBe('Look at `src/render.ts` please');
  });

  it('sends a picked symbol as its path and line range', async () => {
    installApi();
    const onSend = vi.fn();
    render(<MessageInput {...baseProps} onSend={onSend} />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;

    type(textarea, 'Explain @renderV');
    await waitFor(() => expect(screen.getByTestId('code-ref-popup')).toBeTruthy());
    pickOption('symbol:src/view.ts:120:renderView');
    await waitFor(() => expect(textarea.value).toBe('Explain @renderView '));

    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSend.mock.calls[0][0]).toBe('Explain `src/view.ts:120-164`');
    expect(onSend.mock.calls[0][0]).not.toMatch(/`\//);
  });

  it('reads the current selection from the editor when it is picked', async () => {
    const { activeEditorRef } = installApi();
    const onSend = vi.fn();
    render(<MessageInput {...baseProps} onSend={onSend} />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;

    type(textarea, '@');
    await waitFor(() => expect(screen.getByText('Current selection')).toBeTruthy());
    expect(screen.getByText('Current file')).toBeTruthy();
    pickOption('current:selection');
    await waitFor(() => expect(textarea.value).toBe('@a.ts:11-14 '));
    expect(activeEditorRef).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSend.mock.calls[0][0]).toBe('`src/a.ts:11-14`');
  });

  it('merges agent mentions into the same picker in multi-agent sessions', async () => {
    installApi({ items: [FILE] });
    const onSend = vi.fn();
    render(<MessageInput {...baseProps} onSend={onSend} enableMentions sessionAgents={AGENTS} />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;

    type(textarea, '@Re');
    await waitFor(() => expect(screen.getByTestId('code-ref-popup')).toBeTruthy());
    expect(screen.getByText('Agents')).toBeTruthy();
    expect(screen.getAllByRole('listbox')).toHaveLength(1);
    pickOption('agent:a2');
    await waitFor(() => expect(textarea.value).toBe('@Renderer '));

    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSend.mock.calls[0][0]).toBe('@Renderer');
  });

  it('keeps # tags working next to code references', async () => {
    installApi();
    chat.searchRefs.mockResolvedValue({
      suggestions: [
        { kind: 'card', targetId: 'c1', label: 'WEB-1', detail: 'Bug', projectId: 'web' },
      ],
    });
    const onSend = vi.fn();
    render(<MessageInput {...baseProps} onSend={onSend} />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;

    type(textarea, '@ren');
    await waitFor(() => expect(screen.getByTestId('code-ref-popup')).toBeTruthy());
    fireEvent.keyDown(textarea, { key: 'Enter' });
    await waitFor(() => expect(textarea.value).toBe('@render.ts '));
    // The pick puts the caret back after a frame; type after that, as a person would.
    await new Promise((r) => requestAnimationFrame(r));
    type(textarea, '@render.ts for #WEB');
    await waitFor(() => expect(screen.getByTestId('hub-chat-mention-popup')).toBeTruthy());
    fireEvent.keyDown(textarea, { key: 'Enter' });
    await waitFor(() => expect(textarea.value).toBe('@render.ts for #WEB-1 '));
    await new Promise((r) => requestAnimationFrame(r));

    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSend.mock.calls[0][0]).toBe('`src/render.ts` for @[WEB\\-1](card:c1)');
  });
});

describe('composer @ outside Code mode', () => {
  it('does not search the editor and keeps the agent picker', async () => {
    const onSend = vi.fn();
    render(<MessageInput {...baseProps} onSend={onSend} enableMentions sessionAgents={AGENTS} />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    type(textarea, '@Rev');
    await waitFor(() => expect(screen.getByText('Reviewer')).toBeTruthy());
    expect(screen.queryByTestId('code-ref-popup')).toBeNull();
  });

  it('sends @text as typed in a single-agent session', async () => {
    const onSend = vi.fn();
    render(<MessageInput {...baseProps} onSend={onSend} />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    type(textarea, 'ping @render');
    await new Promise((r) => setTimeout(r, 200));
    expect(screen.queryByRole('listbox')).toBeNull();
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSend.mock.calls[0][0]).toBe('ping @render');
  });
});

describe('code reference chips in sent messages', () => {
  const message = (content: string) => ({
    id: 'm1',
    role: 'user',
    content,
    created_at: '2026-12-04T10:00:00Z',
  });

  it('renders references as chips that open the editor at the range in Code mode', () => {
    const onOpenFile = vi.fn();
    render(
      <HubPanelShell
        projectId="p"
        activeTab="chat"
        onSelectTab={vi.fn()}
        onOpenLink={vi.fn()}
        onOpenFile={onOpenFile}
        origin="https://hub.test"
      >
        <ChatMessage message={message('Explain `src/view.ts:120-164` vs `src/app.ts`') as never} />
      </HubPanelShell>,
    );
    const chips = screen.getAllByTestId('code-ref-chip');
    expect(chips.map((c) => c.textContent)).toEqual(['view.ts:120-164', 'app.ts']);
    fireEvent.click(chips[0]);
    expect(onOpenFile).toHaveBeenCalledWith({ path: 'src/view.ts', line: 120 });
  });
});
