import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import ChannelList from './ChannelList';
import type { HubChannel } from '../../utils/hubChannels';

function ch(over: Partial<HubChannel> & { id: string }): HubChannel {
  return {
    sessionId: `s-${over.id}`,
    name: over.id,
    focus: null,
    isMain: false,
    createdAt: '2026-12-01T00:00:00Z',
    lastMessageAt: '2026-12-01T00:00:00Z',
    unreadCount: 0,
    needsInput: false,
    ...over,
  };
}

const CHANNELS = [
  ch({ id: 'main', name: 'Everything', isMain: true }),
  ch({ id: 'rel', name: 'Releases', focus: 'Ship notes', unreadCount: 3 }),
];

function setup(overrides: Partial<Parameters<typeof ChannelList>[0]> = {}) {
  const props = {
    channels: CHANNELS,
    loaded: true,
    activeChannelId: 'main',
    onSelect: vi.fn(),
    onCreate: vi.fn().mockResolvedValue(undefined),
    onUpdate: vi.fn().mockResolvedValue(undefined),
    onArchive: vi.fn().mockResolvedValue(undefined),
    onOpenFullHub: vi.fn(),
    ...overrides,
  };
  render(<ChannelList {...props} />);
  return props;
}

describe('ChannelList', () => {
  it('lists Everything as the main channel with no agents or Server Agent row', () => {
    setup();
    const main = screen.getByTestId('channel-main');
    expect(main.textContent).toContain('Everything');
    expect(main.textContent).toContain('Your main channel');
    expect(screen.getByTestId('channel-rel').textContent).toContain('Ship notes');
    expect(document.body.textContent).not.toContain('Server Agent');
    expect(document.body.textContent).not.toContain('Orchestrate');
  });

  it('shows unread on other channels and opens one on click', () => {
    const props = setup();
    expect(screen.getByTestId('channel-unread-rel').textContent).toBe('3');
    fireEvent.click(screen.getByTestId('channel-rel'));
    expect(props.onSelect).toHaveBeenCalledWith('rel');
  });

  it('creates a channel with a name and an optional focus', async () => {
    const props = setup();
    fireEvent.click(screen.getByTestId('channel-new'));
    fireEvent.change(screen.getByTestId('channel-name-input'), { target: { value: ' Ideas ' } });
    fireEvent.change(screen.getByTestId('channel-focus-input'), {
      target: { value: 'Product ideas' },
    });
    fireEvent.click(screen.getByTestId('channel-save'));
    await waitFor(() =>
      expect(props.onCreate).toHaveBeenCalledWith({ name: 'Ideas', focus: 'Product ideas' }),
    );
    await waitFor(() => expect(screen.queryByTestId('channel-edit-dialog')).toBeNull());
  });

  it('refuses the reserved Everything name for a new channel', () => {
    setup();
    fireEvent.click(screen.getByTestId('channel-new'));
    fireEvent.change(screen.getByTestId('channel-name-input'), { target: { value: 'everything' } });
    expect((screen.getByTestId('channel-save') as HTMLButtonElement).disabled).toBe(true);
  });

  it('renames and archives from the channel menu', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const props = setup();
    fireEvent.click(screen.getByTestId('channel-menu-rel'));
    fireEvent.click(screen.getByTestId('channel-menu-edit'));
    fireEvent.change(screen.getByTestId('channel-name-input'), { target: { value: 'Launches' } });
    fireEvent.click(screen.getByTestId('channel-save'));
    await waitFor(() =>
      expect(props.onUpdate).toHaveBeenCalledWith('rel', { name: 'Launches', focus: 'Ship notes' }),
    );

    fireEvent.click(screen.getByTestId('channel-menu-rel'));
    fireEvent.click(screen.getByTestId('channel-menu-archive'));
    await waitFor(() => expect(props.onArchive).toHaveBeenCalledWith('rel'));
    confirm.mockRestore();
  });

  it('offers no archive or rename for Everything, only its focus', async () => {
    const props = setup();
    fireEvent.click(screen.getByTestId('channel-menu-main'));
    const menu = screen.getByRole('menu');
    expect(within(menu).queryByTestId('channel-menu-archive')).toBeNull();
    fireEvent.click(within(menu).getByTestId('channel-menu-edit'));
    expect(screen.queryByTestId('channel-name-input')).toBeNull();
    fireEvent.change(screen.getByTestId('channel-focus-input'), { target: { value: 'Triage' } });
    fireEvent.click(screen.getByTestId('channel-save'));
    await waitFor(() => expect(props.onUpdate).toHaveBeenCalledWith('main', { focus: 'Triage' }));
  });
});
