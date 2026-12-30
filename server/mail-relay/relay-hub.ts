/**
 * How the relay hears from the Hub and tells it what happened. Both calls go out from
 * here. While the Hub is away the relay goes on with the configuration it has, and
 * what there is to report waits in its database.
 */
import type { RelayConfig, RelayReport } from './mail-wire.js';
import type { MailRelay } from './relay.js';

export interface HubLinkOptions {
  url: string;
  token: string;
  relay: MailRelay;
  /** What to do after a new configuration, such as looking after custom domains. */
  onConfig?: () => void;
  fetch?: typeof fetch;
  log?: (line: string) => void;
}

const problemOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function createHubLink(opts: HubLinkOptions) {
  const { url, token, relay, onConfig = () => {} } = opts;
  const get = opts.fetch ?? fetch;
  const log = opts.log ?? ((line: string) => console.log(`[mail-relay] ${line}`));
  const headers = { Authorization: `Bearer ${token}` };
  let version = '';

  return {
    /** One held request. Resolves to false when the Hub could not be asked. */
    async pull(): Promise<boolean> {
      try {
        const res = await get(`${url}/api/production-mail/config`, {
          headers: { ...headers, 'If-None-Match': `"${version}"` },
          signal: AbortSignal.timeout(60_000),
        });
        if (res.status === 304) return true;
        const next = /^"([0-9a-f]+)"$/.exec(res.headers.get('etag') ?? '')?.[1];
        if (res.status !== 200 || !next) throw new Error(`the Hub answered ${res.status}`);
        relay.applyConfig((await res.json()) as RelayConfig);
        version = next;
        log(`configuration ${version}`);
        onConfig();
        return true;
      } catch (err) {
        log(`no configuration: ${problemOf(err)}`);
        return false;
      }
    },

    /** Resolves to true when there may be more to send at once. */
    async push(): Promise<boolean> {
      const report: RelayReport = relay.report();
      try {
        const res = await get(`${url}/api/production-mail/report`, {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify(report),
          signal: AbortSignal.timeout(30_000),
        });
        if (res.status !== 204) throw new Error(`the Hub answered ${res.status}`);
        relay.reportArrived(report);
        return report.messages.length > 0;
      } catch (err) {
        log(`report not delivered: ${problemOf(err)}`);
        return false;
      }
    },
  };
}
