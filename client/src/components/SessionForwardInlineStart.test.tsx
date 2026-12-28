import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ExtractedForward } from '@shared/utils/extractForwardBlocks';
import { hubRelayStartAction } from '@shared/utils/hubRelay';
import { orchestrateLaunch } from '../utils/orchestrateLaunchSettings';

const { dispatchSession, getOrchestrateLaunch } = vi.hoisted(() => ({
  dispatchSession: vi.fn(),
  getOrchestrateLaunch: vi.fn(),
}));
vi.mock('../utils/api', () => ({
  api: { dispatchSession, getOrchestrateLaunch, cancelOrchestrateAutoStart: vi.fn() },
}));
// The desktop app's own window, where a linked project starts cards by place.
const desktopLocalUi = vi.hoisted(() => ({ on: false }));
vi.mock('../utils/codeMode', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/codeMode')>()),
  isDesktopLocalUi: () => desktopLocalUi.on,
}));

const {
  SessionForwardSlot,
  SessionForwardInlineContext,
  SessionForwardChatProvider,
  forwardStore,
  forwardDock,
  inlineStartActionFor,
} = await import('./SessionForwardCard');

const base: ExtractedForward = {
  forwardId: 'fwd-1',
  projectId: 'app',
  agentId: 'ada',
  name: 'Fix login',
  summary: 'Repair the login redirect.',
  prompt: 'Fix the login redirect and add a test.',
  mode: 'review',
};
/** The event a hub channel's forward arrives as: the server added `inlineAction`. */
const event = { ...base, inlineAction: hubRelayStartAction(base) } as ExtractedForward;
const KEY = 'session-forward:hub-1:m-1:fwd-1:0';

function slot(inline: boolean, onOpenSession = vi.fn()) {
  return (
    <SessionForwardInlineContext.Provider value={inline}>
      <SessionForwardSlot
        forward={event}
        sessionId="hub-1"
        messageId="m-1"
        onOpenSession={onOpenSession}
      />
    </SessionForwardInlineContext.Provider>
  );
}

describe('SessionForwardInlineStart', () => {
  beforeEach(() => {
    dispatchSession.mockReset();
    getOrchestrateLaunch.mockReset().mockResolvedValue({ settings: null });
    localStorage.clear();
    forwardStore.clear();
    forwardDock.clear();
    orchestrateLaunch.resetForTests();
  });

  it('renders one compact Start in Channels and the full card in Full Hub for the same event', () => {
    const channels = render(slot(true));
    const button = screen.getByTestId('session-forward-inline-start');
    expect(button.textContent).toContain('Start build and review');
    expect(screen.getByText('Repair the login redirect.')).toBeTruthy();
    expect(screen.queryByTestId('session-forward-card')).toBeNull();
    expect(screen.getByTestId('session-forward-inline').getAttribute('data-dispatch-key')).toBe(
      KEY,
    );
    channels.unmount();

    render(slot(false));
    expect(screen.getByTestId('session-forward-card')).toBeTruthy();
    expect(screen.queryByTestId('session-forward-inline-start')).toBeNull();
  });

  it('keeps Start off, with the reason, for a card the server refused', () => {
    render(
      <SessionForwardInlineContext.Provider value>
        <SessionForwardSlot
          forward={{ ...event, refusedReason: 'Agent "ada" cannot host a background session' }}
          sessionId="hub-1"
          messageId="m-1"
        />
      </SessionForwardInlineContext.Provider>,
    );
    const button = screen.getByTestId('session-forward-inline-start') as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(screen.getByText(/Agent "ada" cannot host/)).toBeTruthy();
  });

  it('starts through the card dispatch with the same key, then shows the session link', async () => {
    dispatchSession.mockResolvedValue({
      sessionId: 'started-1',
      agentId: 'ada',
      name: 'Fix login',
      mode: 'review',
    });
    const onOpen = vi.fn();
    render(slot(true, onOpen));
    fireEvent.click(screen.getByTestId('session-forward-inline-start'));
    await waitFor(() => expect(screen.getByTestId('session-forward-inline-open')).toBeTruthy());
    expect(dispatchSession).toHaveBeenCalledTimes(1);
    expect(dispatchSession).toHaveBeenCalledWith(
      'app',
      expect.objectContaining({ agentId: 'ada', mode: 'review', idempotencyKey: KEY }),
      { parentSessionId: 'hub-1' },
    );
    fireEvent.click(screen.getByTestId('session-forward-inline-open'));
    expect(onOpen).toHaveBeenCalledWith('ada', 'started-1');
  });

  it('shows the session the Full Hub card already started instead of a second Start', async () => {
    dispatchSession.mockResolvedValue({ sessionId: 'started-2', agentId: 'ada', mode: 'review' });
    const card = render(slot(false));
    fireEvent.click(screen.getByTestId('session-forward'));
    await waitFor(() => expect(screen.getByTestId('session-forward-open')).toBeTruthy());
    card.unmount();

    render(slot(true));
    expect(screen.queryByTestId('session-forward-inline-start')).toBeNull();
    expect(screen.getByTestId('session-forward-inline-open')).toBeTruthy();
    expect(dispatchSession).toHaveBeenCalledTimes(1);
  });

  it('builds the action from the forward when the event carries none', () => {
    const action = inlineStartActionFor({ ...base, mode: 'manual' });
    expect(action).toMatchObject({
      kind: 'hub_relay_start',
      label: 'Start build',
      forwardId: 'fwd-1',
    });
    expect(inlineStartActionFor(event).label).toBe('Start build and review');
  });

  it("starts a card that named no mode at the project's default, not the carried guess", () => {
    const defaulted = { ...event, modeDefaulted: true as const };
    const action = inlineStartActionFor(defaulted, { defaultSessionMode: 'merge' });
    expect(action).toMatchObject({ mode: 'merge', label: 'Start auto merge' });
    // Project not loaded yet: keep what the event carried.
    expect(inlineStartActionFor(defaulted).label).toBe('Start build and review');
  });

  const linkedProjects = [
    {
      id: 'app',
      mode: 'dev',
      remoteLink: { hubUrl: 'https://hub.example.com', projectId: 'app', gateway: true },
      agents: [{ id: 'hub~0123456789ab~qa', local: false, role: 'qa' }],
    },
  ];
  const renderLocalChatCard = (agentId: string) =>
    render(
      <SessionForwardInlineContext.Provider value>
        <SessionForwardChatProvider projectId="app" sourcePlace="local">
          <SessionForwardSlot
            forward={{ ...event, agentId }}
            sessionId="hub-1"
            messageId="m-1"
            projects={linkedProjects}
          />
        </SessionForwardChatProvider>
      </SessionForwardInlineContext.Provider>,
    );

  it("starts a Local chat's card for a Hub-only agent on the Hub", async () => {
    desktopLocalUi.on = true;
    dispatchSession.mockResolvedValue({ sessionId: 'hub-s', agentId: 'hub~0123456789ab~qa' });
    try {
      renderLocalChatCard('hub~0123456789ab~qa');
      const button = screen.getByTestId('session-forward-inline-start') as HTMLButtonElement;
      expect(button.disabled).toBe(false);
      fireEvent.click(button);
      await waitFor(() => expect(dispatchSession).toHaveBeenCalledTimes(1));
      expect(dispatchSession.mock.calls[0][1].agentId).toBe('hub~0123456789ab~qa');
      expect(dispatchSession.mock.calls[0][1].runner).toBeUndefined();
    } finally {
      desktopLocalUi.on = false;
    }
  });

  it("keeps Start off, with the reason, for a Local chat's card no place can start", () => {
    desktopLocalUi.on = true;
    try {
      renderLocalChatCard('hub~0123456789ab~gone');
      const button = screen.getByTestId('session-forward-inline-start') as HTMLButtonElement;
      expect(button.disabled).toBe(true);
      expect(screen.getByText(/nothing can start it/)).toBeTruthy();
      fireEvent.click(button);
      expect(dispatchSession).not.toHaveBeenCalled();
    } finally {
      desktopLocalUi.on = false;
    }
  });
});
