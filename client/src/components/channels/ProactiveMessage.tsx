import { useState } from 'react';
import {
  PROACTIVE_MESSAGE_ITEM_ACTION_LABELS,
  type ProactiveMessageItem,
  type ProactiveMessageMetadata,
} from '@shared/utils/proactiveChannelMessage';
import type {
  ProactiveOfferAction,
  ProactiveOfferStatus,
} from '@shared/utils/serverAgentProactive';
import { OPEN_SESSION_EVENT } from '@shared/utils/correctionCheck';
import { api } from '../../utils/api';

const STATUS_TEXT: Record<Exclude<ProactiveOfferStatus, 'open'>, string> = {
  accepted: 'Started',
  opened: 'Opened',
  dismissed: 'Not now',
  expired: 'No longer needed',
  suppressed: "Won't message you about this again",
};

export function proactiveItemStatusText(status: ProactiveOfferStatus): string | null {
  return status === 'open' ? null : STATUS_TEXT[status];
}

/** The lead line the server wrote above the bullets ("Morning. 2 things came up…"). */
export function proactiveLeadLine(content: unknown): string {
  if (typeof content !== 'string') return '';
  return content.split('\n', 1)[0]?.trim() ?? '';
}

type ActFn = (offerId: string, action: ProactiveOfferAction) => Promise<unknown>;
type OpenSessionFn = (agentId: string | null, sessionId: string) => void;

function dispatchOpenSession(agentId: string | null, sessionId: string): void {
  window.dispatchEvent(new CustomEvent(OPEN_SESSION_EVENT, { detail: { agentId, sessionId } }));
}

/**
 * A proactive check's message in Channels: the lead line, then one bullet per
 * finding with Start / Not now / Don't message me. Item state comes from the
 * message metadata, which the server rewrites (and rebroadcasts) after each
 * action, so the bullet updates in place.
 */
export default function ProactiveMessage({
  content,
  metadata,
  assistantName,
  accentColor,
  act = (offerId, action) => api.actOnServerAgentOffer(offerId, action),
  openSession = dispatchOpenSession,
}: {
  content: unknown;
  metadata: ProactiveMessageMetadata;
  assistantName: string;
  accentColor?: string;
  act?: ActFn;
  openSession?: OpenSessionFn;
}) {
  const lead = proactiveLeadLine(content);
  return (
    <div className="my-2 min-w-0" data-testid="proactive-message">
      <div className="mb-1 text-[12px] font-semibold" style={{ color: accentColor }}>
        {assistantName}
      </div>
      {lead && <p className="mb-2 text-sm text-gray-200">{lead}</p>}
      <ul className="space-y-2">
        {metadata.items.map((item) => (
          <ProactiveItem key={item.offerId} item={item} act={act} openSession={openSession} />
        ))}
      </ul>
    </div>
  );
}

/** The act response, shown until the message's metadata catches up to it. */
export type AnsweredState = {
  status: ProactiveOfferStatus;
  /** The item revision when the action was sent. */
  base: number;
  /** The offer revision the response carried, when it carried one. */
  revision: number | null;
};

/**
 * The status to show for an item. The act response shows at once, but only
 * until the message metadata moves past it: any newer revision (including a
 * reopen back to `open` after a failed start) wins over the cached answer.
 */
export function itemStatus(
  item: Pick<ProactiveMessageItem, 'status' | 'revision'>,
  answered: AnsweredState | null,
): ProactiveOfferStatus {
  if (!answered) return item.status;
  const metadataBehind =
    answered.revision != null ? item.revision < answered.revision : item.revision <= answered.base;
  return metadataBehind ? answered.status : item.status;
}

function ProactiveItem({
  item,
  act,
  openSession,
}: {
  item: ProactiveMessageItem;
  act: ActFn;
  openSession: OpenSessionFn;
}) {
  const [pending, setPending] = useState<ProactiveOfferAction | null>(null);
  const [choosingNever, setChoosingNever] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [answered, setAnswered] = useState<AnsweredState | null>(null);
  const status = itemStatus(item, answered);
  const statusText = proactiveItemStatusText(status);
  const open = status === 'open';

  const run = async (action: ProactiveOfferAction) => {
    if (pending) return;
    setPending(action);
    setError(null);
    try {
      const base = item.revision;
      const res = (await act(item.offerId, action)) as {
        offer?: { status?: unknown; revision?: unknown };
      } | null;
      const next = res?.offer?.status;
      if (typeof next === 'string') {
        setAnswered({
          status: next as ProactiveOfferStatus,
          base,
          revision: typeof res?.offer?.revision === 'number' ? res.offer.revision : null,
        });
      }
      setChoosingNever(false);
    } catch (err: any) {
      setError(err?.message || 'That did not go through. Try again.');
    } finally {
      setPending(null);
    }
  };

  // Following the link means the user is handling it, so an open item closes.
  // Navigation never waits on the close: a failed call leaves the item open.
  const openLinkedSession = () => {
    if (!item.sessionId) return;
    if (open && !pending) void run('open');
    openSession(item.agentId, item.sessionId);
  };

  const button =
    'rounded-md border border-gray-700 px-2 py-0.5 text-[12px] text-gray-200 hover:bg-gray-800 disabled:opacity-50';

  return (
    <li
      className="flex gap-2 text-sm text-gray-200"
      data-testid={`proactive-item-${item.offerId}`}
      data-status={status}
    >
      <span aria-hidden className="mt-[7px] size-1.5 shrink-0 rounded-full bg-gray-500" />
      <div className="min-w-0 flex-1">
        <div className={`font-medium ${open ? '' : 'text-gray-400'}`}>{item.title}</div>
        {item.sessionId && (
          <button
            type="button"
            onClick={openLinkedSession}
            data-testid={`proactive-open-session-${item.offerId}`}
            className="text-[13px] text-sky-400 underline-offset-2 hover:text-sky-300 hover:underline"
          >
            {PROACTIVE_MESSAGE_ITEM_ACTION_LABELS.open}
          </button>
        )}
        {item.reason && <div className="text-[13px] text-gray-400">{item.reason}</div>}
        {open && item.action && (
          <div className="text-[13px] text-gray-500">If you start it: {item.action}</div>
        )}
        {statusText ? (
          <div
            className="mt-1 text-[12px] italic text-gray-500"
            data-testid={`proactive-item-status-${item.offerId}`}
          >
            {statusText}
          </div>
        ) : choosingNever ? (
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <span className="text-[12px] text-gray-400">Stop messaging me about:</span>
            <button
              type="button"
              disabled={!!pending}
              onClick={() => void run('never')}
              data-testid={`proactive-never-this-${item.offerId}`}
              className={button}
            >
              Just this
            </button>
            <button
              type="button"
              disabled={!!pending}
              onClick={() => void run('never_kind')}
              data-testid={`proactive-never-kind-${item.offerId}`}
              className={button}
            >
              Anything like this
            </button>
            <button
              type="button"
              disabled={!!pending}
              onClick={() => setChoosingNever(false)}
              className="px-1 text-[12px] text-gray-500 hover:text-gray-300"
            >
              Cancel
            </button>
          </div>
        ) : (
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={!!pending}
              onClick={() => void run('accept')}
              data-testid={`proactive-start-${item.offerId}`}
              className="rounded-md bg-sky-700 px-2 py-0.5 text-[12px] font-medium text-white hover:bg-sky-600 disabled:opacity-50"
            >
              {pending === 'accept' ? 'Starting…' : PROACTIVE_MESSAGE_ITEM_ACTION_LABELS.accept}
            </button>
            <button
              type="button"
              disabled={!!pending}
              onClick={() => void run('snooze')}
              data-testid={`proactive-snooze-${item.offerId}`}
              className={button}
            >
              {PROACTIVE_MESSAGE_ITEM_ACTION_LABELS.snooze}
            </button>
            <button
              type="button"
              disabled={!!pending}
              onClick={() => setChoosingNever(true)}
              data-testid={`proactive-never-${item.offerId}`}
              className="px-1 text-[12px] text-gray-500 hover:text-gray-300 disabled:opacity-50"
            >
              {PROACTIVE_MESSAGE_ITEM_ACTION_LABELS.never}
            </button>
          </div>
        )}
        {error && <div className="mt-1 text-[12px] text-red-300">{error}</div>}
      </div>
    </li>
  );
}
