import { useEffect, useRef, useState } from 'react';
import { Hash, MoreHorizontal, Plus } from 'lucide-react';
import BrandLogo from '../BrandLogo';
import ChannelEditDialog from './ChannelEditDialog';
import {
  channelDisplayName,
  channelSubtitle,
  channelUnread,
  unreadBadgeText,
  type HubChannel,
} from '../../utils/hubChannels';

type ChannelListProps = {
  channels: readonly HubChannel[];
  loaded: boolean;
  activeChannelId: string | null;
  onSelect: (channelId: string) => void;
  onCreate: (input: { name: string; focus: string | null }) => Promise<unknown>;
  onUpdate: (
    channelId: string,
    input: { name?: string; focus?: string | null },
  ) => Promise<unknown>;
  onArchive: (channelId: string) => Promise<unknown>;
  onOpenFullHub: () => void;
};

type Editing = { mode: 'create' } | { mode: 'edit'; channel: HubChannel };

/** Channels' left pane: Everything first, the user's other channels, and New channel. */
export default function ChannelList({
  channels,
  loaded,
  activeChannelId,
  onSelect,
  onCreate,
  onUpdate,
  onArchive,
  onOpenFullHub,
}: ChannelListProps) {
  const [editing, setEditing] = useState<Editing | null>(null);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const archive = async (channel: HubChannel) => {
    setMenuFor(null);
    if (
      !window.confirm(`Archive ${channel.name}? Its chat is hidden and any running turn stops.`)
    ) {
      return;
    }
    try {
      setError(null);
      await onArchive(channel.id);
    } catch (err: any) {
      setError(err?.message || 'Could not archive the channel');
    }
  };

  return (
    <aside
      className="flex h-full w-[min(18rem,100vw)] max-w-full md:w-[280px] flex-col overflow-x-hidden border-r border-gray-800 bg-gray-950 text-gray-100 electron-no-drag"
      data-testid="channel-list"
      aria-label="Channels"
    >
      <header className="flex items-center gap-2 px-3 pt-3 pb-2">
        <BrandLogo variant="mark" size="sm" className="shrink-0" />
        <h1 className="min-w-0 flex-1 text-[15px] font-semibold tracking-tight text-gray-100">
          Channels
        </h1>
        <button
          type="button"
          onClick={onOpenFullHub}
          className="rounded-full border border-gray-700 px-2.5 py-1 text-[12px] text-gray-300 hover:bg-gray-800 hover:text-white"
          data-testid="channels-open-full-hub"
        >
          Full Hub
        </button>
      </header>

      <ul className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {channels.map((channel) => {
          const selected = channel.id === activeChannelId;
          const unread = unreadBadgeText(channelUnread(channel, activeChannelId));
          const subtitle = channelSubtitle(channel);
          return (
            <li
              key={channel.id}
              className="group relative flex items-center"
              data-testid={`channel-row-${channel.id}`}
            >
              <button
                type="button"
                onClick={() => onSelect(channel.id)}
                aria-current={selected ? 'true' : undefined}
                data-testid={channel.isMain ? 'channel-main' : `channel-${channel.id}`}
                className={`flex min-w-0 flex-1 items-center gap-2.5 rounded-xl px-2.5 py-2 pr-9 text-left transition-colors ${
                  selected ? 'bg-gray-800 text-white' : 'text-gray-300 hover:bg-gray-900'
                }`}
              >
                <Hash size={16} className="shrink-0 text-gray-500" aria-hidden />
                <span className="min-w-0 flex-1">
                  <span
                    className={`block truncate text-[14px] ${unread ? 'font-semibold text-white' : 'font-medium'}`}
                  >
                    {channelDisplayName(channel)}
                  </span>
                  {(subtitle || channel.needsInput) && (
                    <span
                      className={`block truncate text-[12px] ${
                        channel.needsInput ? 'text-rose-300' : 'text-gray-500'
                      }`}
                    >
                      {channel.needsInput ? 'Needs you' : subtitle}
                    </span>
                  )}
                </span>
                {unread && (
                  <span
                    className="ml-1 shrink-0 rounded-full bg-sky-500 px-1.5 text-[11px] font-semibold leading-[18px] text-white"
                    data-testid={`channel-unread-${channel.id}`}
                  >
                    {unread}
                  </span>
                )}
              </button>
              <button
                type="button"
                aria-label={`${channelDisplayName(channel)} options`}
                aria-haspopup="menu"
                aria-expanded={menuFor === channel.id}
                data-testid={`channel-menu-${channel.id}`}
                onClick={() => setMenuFor((prev) => (prev === channel.id ? null : channel.id))}
                className="absolute right-1.5 rounded-md p-1 text-gray-500 opacity-60 hover:bg-gray-700 hover:text-white group-hover:opacity-100 focus:opacity-100"
              >
                <MoreHorizontal size={15} />
              </button>
              {menuFor === channel.id && (
                <ChannelMenu
                  channel={channel}
                  onClose={() => setMenuFor(null)}
                  onEdit={() => {
                    setMenuFor(null);
                    setEditing({ mode: 'edit', channel });
                  }}
                  onArchive={() => void archive(channel)}
                />
              )}
            </li>
          );
        })}
        {loaded && channels.length === 0 && (
          <li className="px-3 py-6 text-center text-[13px] text-gray-500">
            Channels are not available right now.
          </li>
        )}
      </ul>

      {error && <p className="px-3 pb-1 text-[12px] text-red-300">{error}</p>}
      <div className="border-t border-gray-800 p-2">
        <button
          type="button"
          onClick={() => setEditing({ mode: 'create' })}
          data-testid="channel-new"
          className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-[14px] text-gray-300 hover:bg-gray-900 hover:text-white"
        >
          <Plus size={16} aria-hidden />
          New channel
        </button>
      </div>

      {editing && (
        <ChannelEditDialog
          channel={editing.mode === 'edit' ? editing.channel : null}
          onCancel={() => setEditing(null)}
          onSave={async (input) => {
            if (editing.mode === 'edit') {
              const patch: { name?: string; focus: string | null } = { focus: input.focus };
              if (!editing.channel.isMain) patch.name = input.name;
              await onUpdate(editing.channel.id, patch);
            } else {
              await onCreate(input);
            }
            setEditing(null);
          }}
        />
      )}
    </aside>
  );
}

function ChannelMenu({
  channel,
  onClose,
  onEdit,
  onArchive,
}: {
  channel: HubChannel;
  onClose: () => void;
  onEdit: () => void;
  onArchive: () => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const onDown = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) onClose();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [onClose]);
  return (
    <div
      ref={ref}
      role="menu"
      className="absolute right-1 top-full z-30 mt-1 w-40 overflow-hidden rounded-lg border border-gray-700 bg-gray-900 py-1 text-[13px] shadow-lg"
    >
      <button
        type="button"
        role="menuitem"
        onClick={onEdit}
        data-testid="channel-menu-edit"
        className="block w-full px-3 py-1.5 text-left text-gray-200 hover:bg-gray-800"
      >
        {channel.isMain ? 'Edit focus' : 'Rename'}
      </button>
      {!channel.isMain && (
        <button
          type="button"
          role="menuitem"
          onClick={onArchive}
          data-testid="channel-menu-archive"
          className="block w-full px-3 py-1.5 text-left text-red-300 hover:bg-gray-800"
        >
          Archive
        </button>
      )}
    </div>
  );
}
