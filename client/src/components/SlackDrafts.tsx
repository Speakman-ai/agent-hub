import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Loader2, Trash2 } from 'lucide-react';
import type { SlackDraftWire } from '@shared/utils/slackInbox';
import { api } from '../utils/api';

function DraftCard({ draft, onSettled }: { draft: SlackDraftWire; onSettled: () => void }) {
  const [text, setText] = useState(draft.text);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sending = busy || draft.status === 'sending';
  const unconfirmed = draft.status === 'unconfirmed';
  const trimmed = text.trim();

  const run = async (call: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await call();
    } catch (err: any) {
      setError(err?.message || 'Request failed');
    } finally {
      setBusy(false);
      onSettled();
    }
  };

  return (
    <div
      className="rounded-lg border border-amber-500/40 bg-amber-950/20 p-3 text-sm"
      data-testid={`slack-draft-${draft.id}`}
    >
      <div className="text-xs font-medium text-amber-200/90">
        {unconfirmed ? 'Slack reply not confirmed' : 'Slack reply awaiting your approval'}
        {` · ${draft.channelName ?? draft.channelId} (${draft.teamName})`}
        {draft.threadTs ? ', in thread' : ''}
      </div>
      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        disabled={sending}
        rows={Math.min(8, Math.max(2, text.split('\n').length))}
        aria-label="Slack reply"
        className="mt-2 w-full resize-y rounded border border-gray-700 bg-gray-950 px-2 py-1 text-sm text-white outline-none focus:border-blue-500"
      />
      {(error || draft.error) && (
        <div className="mt-1 text-xs text-red-300">{error || draft.error}</div>
      )}
      <div className="mt-2 flex gap-2">
        <button
          type="button"
          disabled={sending || !trimmed}
          onClick={() =>
            run(() =>
              api.approveSlackDraft(
                draft.id,
                draft.revision,
                trimmed === draft.text ? undefined : trimmed,
              ),
            )
          }
          className="inline-flex items-center gap-1 rounded bg-blue-600 px-2 py-1 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-50"
        >
          {sending ? <Loader2 size={12} className="animate-spin" /> : <Check size={12} />}
          {unconfirmed ? 'Send again' : 'Approve and send'}
        </button>
        <button
          type="button"
          disabled={sending}
          onClick={() => run(() => api.discardSlackDraft(draft.id, draft.revision))}
          className="inline-flex items-center gap-1 rounded border border-gray-700 px-2 py-1 text-xs text-gray-300 hover:bg-gray-800 disabled:opacity-50"
        >
          <Trash2 size={12} />
          Discard
        </button>
      </div>
    </div>
  );
}

/**
 * Slack replies agents wrote that still need the owner: all of them, or one
 * session's. Renders nothing when there are none.
 */
export default function SlackDrafts({
  sessionId,
  connectionId,
}: {
  sessionId?: string;
  connectionId?: string;
}) {
  const [drafts, setDrafts] = useState<SlackDraftWire[]>([]);
  const [error, setError] = useState(false);
  const seq = useRef(0);

  const reload = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const body = await api.listSlackDrafts(sessionId);
      if (mine !== seq.current) return;
      setDrafts(body?.drafts ?? []);
      setError(false);
    } catch {
      if (mine === seq.current) setError(true);
    }
  }, [sessionId]);

  useEffect(() => {
    setDrafts([]);
    void reload();
    const onChange = () => void reload();
    window.addEventListener('slack_draft_update', onChange);
    window.addEventListener('agenthub:ws_reconnected', onChange);
    return () => {
      seq.current++;
      window.removeEventListener('slack_draft_update', onChange);
      window.removeEventListener('agenthub:ws_reconnected', onChange);
    };
  }, [reload]);

  const shown = drafts.filter((d) => !connectionId || d.connectionId === connectionId);
  if (!shown.length && !error) return null;
  return (
    <div className="space-y-2" data-testid="slack-drafts">
      {error && (
        <div className="text-xs text-red-300">
          Could not load Slack replies awaiting approval.{' '}
          <button type="button" className="underline" onClick={() => void reload()}>
            Retry
          </button>
        </div>
      )}
      {shown.map((d) => (
        // Keyed by its text too, so an agent-side or other-tab change is never hidden by the editor.
        <DraftCard key={`${d.id}:${d.text}`} draft={d} onSettled={() => void reload()} />
      ))}
    </div>
  );
}
