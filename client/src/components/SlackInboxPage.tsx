import { useCallback, useEffect, useRef, useState } from 'react';
import { AtSign, Loader2, Plus, Unplug, X } from 'lucide-react';
import type { SessionWire } from '@shared/types';
import type { CaptureCardDraft } from '@shared/utils/captureCard';
import {
  buildSlackCardDraft,
  buildSlackSessionSeed,
  buildSlackTodoDraft,
  slackConversationLabel,
  type SlackConnectionWire,
  type SlackConversationWire,
  type SlackMessageWire,
} from '@shared/utils/slackInbox';
import { api } from '../utils/api';
import CaptureToTicketModal from './CaptureToTicketModal';
import SlackConnectForm from './SlackConnectForm';
import SlackConversation, { SlackMessageRow, type SlackMessageActions } from './SlackConversation';
import SlackDrafts from './SlackDrafts';
import StartSessionModal from './StartSessionModal';

const LIST_POLL_MS = 60_000;

type Open = { channelId: string; title: string; threadTs: string | null };

/** The user's own Slack: DMs, mentions and chosen channels, one workspace at a time. */
export default function SlackInboxPage({
  onSessionStarted,
}: {
  onSessionStarted?: (session: SessionWire) => void;
}) {
  const [connections, setConnections] = useState<SlackConnectionWire[] | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setConnections((await api.listSlackConnections()).connections);
    } catch (err: any) {
      setError(err?.message || 'Failed to load Slack');
    }
  }, []);
  useEffect(() => void load(), [load]);

  if (!connections) {
    return (
      <div className="p-6 text-sm text-gray-400">
        {error ? (
          <>
            <p className="text-red-300">{error}</p>
            <button type="button" onClick={() => void load()} className="mt-2 underline">
              Retry
            </button>
          </>
        ) : (
          <Loader2 size={18} className="animate-spin" />
        )}
      </div>
    );
  }

  const selected = connections.find((c) => c.id === selectedId) ?? connections[0];
  const showForm = adding || !selected;

  const disconnect = async (c: SlackConnectionWire) => {
    if (
      !window.confirm(`Disconnect ${c.teamName}? Replies waiting for approval there are deleted.`)
    )
      return;
    try {
      await api.disconnectSlack(c.id);
      await load();
    } catch (err: any) {
      setError(err?.message || 'Failed to disconnect');
    }
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="slack-inbox">
      {connections.length > 0 && (
        <div className="flex items-center gap-1 overflow-x-auto border-b border-gray-800 px-3 py-2">
          {connections.map((c) => (
            <button
              key={c.id}
              type="button"
              onClick={() => {
                setSelectedId(c.id);
                setAdding(false);
              }}
              aria-pressed={!showForm && c.id === selected?.id}
              className={`whitespace-nowrap rounded px-3 py-1 text-sm ${
                !showForm && c.id === selected?.id
                  ? 'bg-gray-800 text-white'
                  : 'text-gray-400 hover:text-white'
              }`}
            >
              {c.teamName}
            </button>
          ))}
          <button
            type="button"
            onClick={() => setAdding(true)}
            className="inline-flex items-center gap-1 whitespace-nowrap px-2 py-1 text-sm text-gray-400 hover:text-white"
          >
            <Plus size={14} /> Add workspace
          </button>
          {!showForm && selected && (
            <button
              type="button"
              onClick={() => void disconnect(selected)}
              className="ml-auto inline-flex items-center gap-1 whitespace-nowrap px-2 py-1 text-xs text-gray-500 hover:text-white"
            >
              <Unplug size={12} /> Disconnect
            </button>
          )}
        </div>
      )}
      {error && <p className="px-3 py-2 text-xs text-red-300">{error}</p>}
      {showForm ? (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <SlackConnectForm
            onCancel={selected ? () => setAdding(false) : undefined}
            onConnected={(c) => {
              setAdding(false);
              setSelectedId(c.id);
              void load();
            }}
          />
        </div>
      ) : (
        <Workspace key={selected.id} connection={selected} onSessionStarted={onSessionStarted} />
      )}
    </div>
  );
}

function Workspace({
  connection,
  onSessionStarted,
}: {
  connection: SlackConnectionWire;
  onSessionStarted?: (session: SessionWire) => void;
}) {
  const [conversations, setConversations] = useState<SlackConversationWire[] | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  const [picking, setPicking] = useState(false);
  const [open, setOpen] = useState<Open | null>(null);
  // Phones show the list or the detail, not both.
  const [detailOnPhone, setDetailOnPhone] = useState(false);
  const [ticket, setTicket] = useState<CaptureCardDraft | null>(null);
  const [seed, setSeed] = useState<ReturnType<typeof buildSlackSessionSeed> | null>(null);
  const seq = useRef(0);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const body = await api.listSlackConversations(connection.id);
      if (mine !== seq.current) return;
      setConversations(body.conversations);
      setTruncated(body.truncated);
      setListError(null);
    } catch (err: any) {
      if (mine === seq.current) setListError(err?.message || 'Failed to load conversations');
    }
  }, [connection.id]);

  useEffect(() => {
    void load();
    const timer = setInterval(() => {
      if (!document.hidden) void load();
    }, LIST_POLL_MS);
    return () => {
      seq.current++;
      clearInterval(timer);
    };
  }, [load]);

  const setInInbox = async (c: SlackConversationWire, inInbox: boolean) => {
    try {
      await api.setSlackInboxChannel(connection.id, c.id, inInbox);
      setConversations(
        (all) => all?.map((row) => (row.id === c.id ? { ...row, inInbox } : row)) ?? null,
      );
      void load();
    } catch (err: any) {
      setListError(err?.message || 'Failed to update the channel');
    }
  };

  const contextFor = (message: SlackMessageWire) => ({
    connection,
    conversation: message.channelName ?? open?.title ?? message.channelId,
    message,
  });
  const actions: SlackMessageActions = {
    onSendToAgent: (message, earlier) =>
      setSeed(buildSlackSessionSeed(contextFor(message), earlier)),
    onTicket: (message) => setTicket(buildSlackCardDraft(contextFor(message))),
    onTodo: async (message) => {
      await api.createTodo(buildSlackTodoDraft(contextFor(message)));
    },
  };

  const show = (next: Open | null) => {
    setOpen(next);
    setDetailOnPhone(true);
  };
  const query = filter.trim().toLowerCase();
  const rows = (conversations ?? []).filter(
    (c) =>
      (picking ? c.kind === 'channel' && !c.inInbox : c.inInbox) &&
      (!query || c.name.toLowerCase().includes(query)),
  );

  return (
    <div className="flex min-h-0 flex-1">
      <aside
        className={`w-full flex-col border-r border-gray-800 md:flex md:w-72 ${
          detailOnPhone ? 'hidden' : 'flex'
        }`}
      >
        <div className="space-y-2 p-2">
          <button
            type="button"
            onClick={() => show(null)}
            className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-sm ${
              open ? 'text-gray-300 hover:bg-gray-900' : 'bg-gray-800 text-white'
            }`}
          >
            <AtSign size={14} /> Mentions
          </button>
          <input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder={picking ? 'Find a channel to add' : 'Find a conversation'}
            aria-label={picking ? 'Find a channel to add' : 'Find a conversation'}
            className="w-full rounded border border-gray-800 bg-gray-950 px-2 py-1 text-sm text-white outline-none focus:border-blue-500"
          />
          <button
            type="button"
            onClick={() => {
              setPicking((p) => !p);
              setFilter('');
            }}
            className="px-2 text-xs text-blue-400 hover:underline"
          >
            {picking ? 'Done adding channels' : 'Add channels'}
          </button>
        </div>
        {listError && <p className="px-3 pb-2 text-xs text-red-300">{listError}</p>}
        <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
          {!conversations && !listError && (
            <Loader2 size={18} className="mx-auto my-6 animate-spin text-gray-500" />
          )}
          {rows.map((c) =>
            picking ? (
              <button
                key={c.id}
                type="button"
                onClick={() => void setInInbox(c, true)}
                className="flex w-full items-center justify-between rounded px-2 py-1.5 text-left text-sm text-gray-300 hover:bg-gray-900"
              >
                <span className="truncate">{slackConversationLabel(c)}</span>
                <Plus size={14} />
              </button>
            ) : (
              <div key={c.id} className="group flex items-center">
                <button
                  type="button"
                  onClick={() =>
                    show({ channelId: c.id, title: slackConversationLabel(c), threadTs: null })
                  }
                  className={`min-w-0 flex-1 rounded px-2 py-1.5 text-left ${
                    open?.channelId === c.id ? 'bg-gray-800' : 'hover:bg-gray-900'
                  }`}
                >
                  <span className="block truncate text-sm text-gray-200">
                    {slackConversationLabel(c)}
                  </span>
                  {c.lastMessage && (
                    <span className="block truncate text-xs text-gray-500">
                      {c.lastMessage.text}
                    </span>
                  )}
                </button>
                {c.kind === 'channel' && (
                  <button
                    type="button"
                    onClick={() => void setInInbox(c, false)}
                    aria-label={`Remove ${slackConversationLabel(c)} from the inbox`}
                    className="p-1 text-gray-600 hover:text-white"
                  >
                    <X size={12} />
                  </button>
                )}
              </div>
            ),
          )}
          {conversations && rows.length === 0 && (
            <p className="p-3 text-sm text-gray-500">
              {picking ? 'No other channels you have joined.' : 'No conversations.'}
            </p>
          )}
          {truncated && (
            <p className="p-3 text-xs text-gray-500">
              You are in more conversations than can be listed here.
            </p>
          )}
        </div>
      </aside>
      <section
        className={`min-h-0 min-w-0 flex-1 flex-col md:flex ${detailOnPhone ? 'flex' : 'hidden'}`}
      >
        <div className="max-h-[40%] overflow-y-auto p-3 empty:hidden">
          <SlackDrafts connectionId={connection.id} />
        </div>
        {open ? (
          <SlackConversation
            key={`${open.channelId}:${open.threadTs ?? ''}`}
            connectionId={connection.id}
            {...open}
            actions={actions}
            onOpenThread={(threadTs) => setOpen({ ...open, threadTs })}
            onBack={() =>
              open.threadTs ? setOpen({ ...open, threadTs: null }) : setDetailOnPhone(false)
            }
          />
        ) : (
          <Mentions
            connectionId={connection.id}
            actions={actions}
            onBack={() => setDetailOnPhone(false)}
            onOpen={(m) =>
              show({
                channelId: m.channelId,
                title: m.channelName ?? m.channelId,
                threadTs: m.threadTs,
              })
            }
          />
        )}
      </section>
      {ticket && <CaptureToTicketModal draft={ticket} onClose={() => setTicket(null)} />}
      {seed && (
        <StartSessionModal
          contextLabel={seed.label}
          seedMessage={seed.seed}
          defaultName={seed.name}
          autoTitle
          autoStart
          onClose={() => setSeed(null)}
          onStarted={(session) => onSessionStarted?.(session)}
        />
      )}
    </div>
  );
}

function Mentions({
  connectionId,
  actions,
  onOpen,
  onBack,
}: {
  connectionId: string;
  actions: SlackMessageActions;
  onOpen: (message: SlackMessageWire) => void;
  onBack: () => void;
}) {
  const [messages, setMessages] = useState<SlackMessageWire[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    const load = () =>
      api.listSlackMentions(connectionId).then(
        (body) => {
          if (!live) return;
          setMessages(body.messages);
          setError(null);
        },
        (err: any) => live && setError(err?.message || 'Failed to load mentions'),
      );
    void load();
    const timer = setInterval(() => {
      if (!document.hidden) void load();
    }, LIST_POLL_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [connectionId]);

  return (
    <div className="min-h-0 flex-1 overflow-y-auto py-2" data-testid="slack-mentions">
      <button type="button" onClick={onBack} className="px-3 py-1 text-xs text-blue-400 md:hidden">
        Conversations
      </button>
      {error && <p className="px-3 py-2 text-xs text-red-300">{error}</p>}
      {!messages && !error && (
        <Loader2 size={18} className="mx-auto my-6 animate-spin text-gray-500" />
      )}
      {messages?.length === 0 && (
        <p className="p-6 text-center text-sm text-gray-500">Nobody has mentioned you recently.</p>
      )}
      {messages?.map((m) => (
        <SlackMessageRow
          key={`${m.channelId}:${m.ts}`}
          message={m}
          actions={actions}
          onOpenThread={() => onOpen(m)}
        />
      ))}
    </div>
  );
}
