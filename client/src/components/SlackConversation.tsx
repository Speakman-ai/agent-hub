import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  Check,
  ExternalLink,
  ListTodo,
  Loader2,
  MessageSquarePlus,
  Paperclip,
  Send,
  Ticket,
} from 'lucide-react';
import {
  applyNewestSlackPage,
  applyOlderSlackPage,
  slackOlderBoundary,
  slackTsToIso,
  type SlackMessageView,
  type SlackMessageWire,
} from '@shared/utils/slackInbox';
import { api } from '../utils/api';
import { isSubmitEnter } from '../utils/keyboard';
import { formatDateTime } from '../utils/time';
import { useStickToBottom } from '../hooks/useStickToBottom';

const POLL_MS = 10_000;

export interface SlackMessageActions {
  onSendToAgent: (message: SlackMessageWire, earlier: SlackMessageWire[]) => void;
  onTicket: (message: SlackMessageWire) => void;
  onTodo: (message: SlackMessageWire) => Promise<void>;
}

export function SlackMessageRow({
  message,
  earlier = [],
  actions,
  onOpenThread,
}: {
  message: SlackMessageWire;
  earlier?: SlackMessageWire[];
  actions: SlackMessageActions;
  onOpenThread?: () => void;
}) {
  const [todo, setTodo] = useState<'idle' | 'saving' | 'added'>('idle');
  const [error, setError] = useState<string | null>(null);
  const addTodo = async () => {
    setTodo('saving');
    setError(null);
    try {
      await actions.onTodo(message);
      setTodo('added');
    } catch (err: any) {
      setTodo('idle');
      setError(err?.message || 'Failed to add to todos');
    }
  };
  const action = 'inline-flex items-center gap-1 hover:text-white disabled:opacity-60';
  return (
    <div
      className="rounded px-3 py-2 hover:bg-gray-900"
      data-testid={`slack-message-${message.ts}`}
    >
      <div className="flex items-baseline gap-2 text-xs">
        <span className="font-semibold text-gray-200">
          {message.isSelf ? 'You' : message.userName}
        </span>
        {message.channelName && <span className="text-gray-400">{message.channelName}</span>}
        <span className="text-gray-500">{formatDateTime(slackTsToIso(message.ts))}</span>
      </div>
      <p className="mt-0.5 whitespace-pre-wrap break-words text-sm text-gray-200">{message.text}</p>
      {message.fileCount > 0 && (
        <a
          href={message.permalink}
          target="_blank"
          rel="noopener noreferrer"
          className="mt-1 inline-flex items-center gap-1 text-xs text-blue-400 hover:underline"
        >
          <Paperclip size={12} />
          {message.fileCount === 1 ? '1 file' : `${message.fileCount} files`} in Slack
        </a>
      )}
      <div className="mt-1 flex flex-wrap gap-3 text-xs text-gray-500">
        {onOpenThread && (
          <button type="button" onClick={onOpenThread} className={action}>
            {message.channelName
              ? 'Open conversation'
              : message.replyCount
                ? `${message.replyCount} ${message.replyCount === 1 ? 'reply' : 'replies'}`
                : 'Reply in thread'}
          </button>
        )}
        <button
          type="button"
          onClick={() => actions.onSendToAgent(message, earlier)}
          className={action}
        >
          <MessageSquarePlus size={12} /> Send to agent
        </button>
        <button type="button" onClick={() => actions.onTicket(message)} className={action}>
          <Ticket size={12} /> Ticket
        </button>
        <button type="button" onClick={addTodo} disabled={todo !== 'idle'} className={action}>
          {todo === 'added' ? <Check size={12} /> : <ListTodo size={12} />}
          {todo === 'added' ? 'Added to todos' : 'Add to todos'}
        </button>
        <a
          href={message.permalink}
          target="_blank"
          rel="noopener noreferrer"
          className={action}
          aria-label="Open in Slack"
        >
          <ExternalLink size={12} />
        </a>
      </div>
      {error && <p className="mt-1 text-xs text-red-300">{error}</p>}
    </div>
  );
}

/**
 * One conversation or thread. The parent keys it by what is open, so no
 * loaded message or unsent text ever carries over to another conversation.
 */
export default function SlackConversation({
  connectionId,
  channelId,
  title,
  threadTs,
  actions,
  onOpenThread,
  onBack,
}: {
  connectionId: string;
  channelId: string;
  title: string;
  threadTs: string | null;
  actions: SlackMessageActions;
  onOpenThread: (threadTs: string) => void;
  onBack: () => void;
}) {
  const [view, setView] = useState<SlackMessageView | null>(null);
  const messages = view?.messages;
  const olderThan = slackOlderBoundary(view);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const sendingRef = useRef(false);
  const seq = useRef(0);

  const refresh = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const page = await api.listSlackMessages(connectionId, channelId, { threadTs });
      if (mine !== seq.current) return;
      setView((prev) => applyNewestSlackPage(prev, page));
      setError(null);
    } catch (err: any) {
      if (mine === seq.current) setError(err?.message || 'Failed to load messages');
    }
  }, [connectionId, channelId, threadTs]);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => {
      if (!document.hidden) void refresh();
    }, POLL_MS);
    return () => {
      seq.current++;
      clearInterval(timer);
    };
  }, [refresh]);

  const loadOlder = async () => {
    if (!olderThan || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const page = await api.listSlackMessages(connectionId, channelId, { before: olderThan });
      setView((prev) => applyOlderSlackPage(prev, page, olderThan));
    } catch (err: any) {
      setError(err?.message || 'Failed to load older messages');
    } finally {
      setLoadingOlder(false);
    }
  };

  const send = async () => {
    const body = text.trim();
    if (!body || sendingRef.current) return;
    sendingRef.current = true;
    setSending(true);
    setSendError(null);
    try {
      await api.sendSlackMessage(connectionId, channelId, {
        text: body,
        ...(threadTs ? { threadTs } : {}),
      });
      setText('');
      void refresh();
    } catch (err: any) {
      setSendError(err?.message || 'Failed to send');
      void refresh();
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };

  const { scrollRef } = useStickToBottom(channelId, messages?.[messages.length - 1]?.ts);

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="slack-conversation">
      <div className="flex items-center gap-2 border-b border-gray-800 px-3 py-2">
        <button
          type="button"
          onClick={onBack}
          aria-label="Back"
          className={`text-gray-400 hover:text-white ${threadTs ? '' : 'md:hidden'}`}
        >
          <ArrowLeft size={16} />
        </button>
        <h2 className="truncate text-sm font-semibold text-white">
          {threadTs ? `Thread in ${title}` : title}
        </h2>
      </div>
      {error && <p className="px-3 py-2 text-xs text-red-300">{error}</p>}
      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto py-2">
        {olderThan && (
          <button
            type="button"
            onClick={() => void loadOlder()}
            disabled={loadingOlder}
            className="mx-auto block px-3 py-1 text-xs text-blue-400 hover:underline"
          >
            {loadingOlder ? 'Loading...' : 'Load older messages'}
          </button>
        )}
        {!messages && !error && (
          <Loader2 size={18} className="mx-auto my-6 animate-spin text-gray-500" />
        )}
        {messages?.length === 0 && (
          <p className="p-6 text-center text-sm text-gray-500">No messages yet.</p>
        )}
        {messages?.map((m, i) => (
          <SlackMessageRow
            key={m.ts}
            message={m}
            earlier={messages.slice(Math.max(0, i - 10), i)}
            actions={actions}
            onOpenThread={threadTs ? undefined : () => onOpenThread(m.threadTs ?? m.ts)}
          />
        ))}
      </div>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
        className="border-t border-gray-800 p-3"
      >
        {sendError && <p className="mb-2 text-xs text-red-300">{sendError}</p>}
        <div className="flex items-end gap-2">
          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (isSubmitEnter(e)) {
                e.preventDefault();
                void send();
              }
            }}
            disabled={sending}
            rows={2}
            aria-label="Message"
            placeholder={threadTs ? 'Reply in thread' : `Message ${title}`}
            className="min-w-0 flex-1 resize-none rounded border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-white outline-none focus:border-blue-500"
          />
          <button
            type="submit"
            disabled={sending || !text.trim()}
            className="inline-flex items-center gap-2 rounded bg-blue-600 px-3 py-2 text-sm font-medium text-white hover:bg-blue-500 disabled:opacity-50"
          >
            {sending ? <Loader2 size={14} className="animate-spin" /> : <Send size={14} />}
            Send
          </button>
        </div>
      </form>
    </div>
  );
}
