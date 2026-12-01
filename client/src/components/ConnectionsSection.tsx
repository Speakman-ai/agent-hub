import { useEffect, useState } from 'react';
import { KeyRound, Loader2, Mail } from 'lucide-react';
import GoogleConnectionSection from './GoogleConnectionSection';
import GoogleOAuthConfigSection from './GoogleOAuthConfigSection';
import GithubConnectionSection from './GithubConnectionSection';
import { getAuthHeaders, getApiBase } from '../utils/connection';
import { getUserRole } from '../utils/auth';

/**
 * Settings → Connections: one card per personal account provider.
 *
 * Providers render in a fixed order. A new provider adds its card to the list
 * below rather than to Account or a provider-specific admin tab.
 */
export default function ConnectionsSection() {
  const [me, setMe] = useState<any>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`${getApiBase()}/auth/me`, { headers: getAuthHeaders() });
        const body = res.ok ? await res.json() : null;
        if (!cancelled) setMe(body?.user || null);
      } catch {
        if (!cancelled) setMe(null);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  if (loading) {
    return (
      <div className="flex items-center gap-2 text-sm text-gray-400">
        <Loader2 size={14} className="animate-spin" />
        Loading connections…
      </div>
    );
  }

  // The server's view of the role wins; the JWT claim covers a failed probe.
  const currentRole = me?.role || getUserRole();
  const isAdminPlus = currentRole === 'Owner' || currentRole === 'Admin';

  return (
    <div className="space-y-6">
      <div>
        <h3 className="text-lg font-semibold mb-1">Connections</h3>
        <p className="text-xs text-gray-500">
          Personal accounts linked to your Agent Hub user. Agents act through these when you ask
          them to read your mail or open a pull request.
        </p>
      </div>

      {me && (
        <section className="bg-gray-800 rounded-xl p-4 space-y-6" aria-label="Google">
          <div>
            <h4 className="text-sm font-medium text-gray-300 flex items-center gap-2">
              <Mail size={14} /> Google
            </h4>
            <p className="text-[11px] text-gray-500 mt-1 leading-relaxed">
              Connect your Google accounts for Calendar, Gmail, Chat, Sheets, and Drive.
              {isAdminPlus && ' As an admin you also configure the server-wide Google OAuth app.'}
            </p>
          </div>

          <div className="h-px bg-gray-700/50" />
          <GoogleConnectionSection bare />

          {isAdminPlus && (
            <>
              <div className="h-px bg-gray-700/50" />
              <GoogleOAuthConfigSection bare />
            </>
          )}
        </section>
      )}

      <section aria-label="GitHub">
        <GithubConnectionSection />
      </section>

      <section className="bg-gray-800 rounded-xl p-4" aria-label="1Password">
        <OnePasswordConnectionSlot />
      </section>
    </div>
  );
}

/** 1Password card body. Holds the status line until the connect UI lands here. */
function OnePasswordConnectionSlot() {
  return (
    <div>
      <h4 className="text-sm font-medium text-gray-300 flex items-center gap-2">
        <KeyRound size={14} /> 1Password
      </h4>
      <p className="text-[11px] text-gray-500 mt-1 leading-relaxed">
        Connecting a 1Password account is coming soon.
      </p>
    </div>
  );
}
