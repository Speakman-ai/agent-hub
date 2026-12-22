import { useState } from 'react';
import { ExternalLink, Loader2 } from 'lucide-react';
import { slackAppCreateUrl, type SlackConnectionWire } from '@shared/utils/slackInbox';
import { api } from '../utils/api';

/** Links one workspace. Each needs its own Slack app, created from a prefilled link. */
export default function SlackConnectForm({
  onConnected,
  onCancel,
}: {
  onConnected: (connection: SlackConnectionWire) => void;
  onCancel?: () => void;
}) {
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const { connection } = await api.connectSlack(token.trim());
      setToken('');
      onConnected(connection);
    } catch (err: any) {
      setError(err?.message || 'Could not connect');
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      onSubmit={submit}
      className="mx-auto w-full max-w-lg space-y-4 p-6 text-sm text-gray-300"
      data-testid="slack-connect"
    >
      <h2 className="text-lg font-semibold text-white">Connect a Slack workspace</h2>
      <p>Repeat these steps for each workspace you want to add.</p>
      <ol className="list-decimal space-y-2 pl-5">
        <li>
          <a
            href={slackAppCreateUrl()}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 text-blue-400 hover:underline"
          >
            Create the Slack app <ExternalLink size={12} />
          </a>
          , pick the workspace, and confirm. The permissions are already filled in.
        </li>
        <li>
          Click <strong>Install to Workspace</strong> and allow it. Some workspaces ask an admin to
          approve it first.
        </li>
        <li>
          Open <strong>OAuth &amp; Permissions</strong>, copy the <strong>User OAuth Token</strong>,
          and paste it here.
        </li>
      </ol>
      <input
        type="password"
        value={token}
        onChange={(e) => setToken(e.target.value)}
        placeholder="xoxp-..."
        aria-label="User OAuth Token"
        autoComplete="off"
        className="w-full rounded border border-gray-700 bg-gray-950 px-3 py-2 text-white outline-none focus:border-blue-500"
      />
      <p className="text-xs text-gray-500">
        The token is stored encrypted. Only you see these messages here; agents in your sessions can
        read them when you ask.
      </p>
      {error && <p className="text-red-300">{error}</p>}
      <div className="flex gap-2">
        <button
          type="submit"
          disabled={busy || !token.trim()}
          className="inline-flex items-center gap-2 rounded bg-blue-600 px-3 py-2 font-medium text-white hover:bg-blue-500 disabled:opacity-50"
        >
          {busy && <Loader2 size={14} className="animate-spin" />}
          Connect
        </button>
        {onCancel && (
          <button type="button" onClick={onCancel} className="px-3 py-2 hover:text-white">
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}
