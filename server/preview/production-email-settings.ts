/**
 * What Terraform says about the mail relay of production apps
 * (`ops/terraform/production-mail.tf`). Off without it. It needs the edge, which gives
 * the apps the domain they send from and serves the unsubscribe links.
 */
import { secondaryHubReason } from '../second-hub.js';
import type { RelayConfig } from '../mail-relay/mail-wire.js';
import { edgeSetup } from './production-edge-settings.js';
import { getMailState } from './production-email-store.js';

export type MailLimits = RelayConfig['limits'];

/** What pages show. */
export interface PublicMail {
  appsBase: string;
  limits: MailLimits;
}

export interface MailSettings extends PublicMail {
  /** Where apps on the production hosts reach the relay. */
  url: string;
  token: string;
}

export type MailSetup =
  | { state: 'off' }
  | { state: 'invalid'; problem: string }
  | { state: 'ready'; settings: MailSettings };

export const DEFAULT_MAIL_LIMITS: MailLimits = {
  transactionalPerDay: 500,
  announcementsPerDay: 2000,
};

export function mailSetup(env: NodeJS.ProcessEnv = process.env): MailSetup {
  const read = (name: string): string => env[`AGENT_HUB_PRODUCTION_MAIL_${name}`]?.trim() ?? '';
  const count = (name: string, fallback: number): number => {
    const n = Number(read(name) || NaN);
    return Number.isInteger(n) && n > 0 ? n : fallback;
  };
  const url = read('URL');
  if (!url || secondaryHubReason(env)) return { state: 'off' };
  const edge = edgeSetup(env);
  if (edge.state !== 'ready') {
    return {
      state: 'invalid',
      problem:
        edge.state === 'invalid'
          ? edge.problem
          : 'Email needs the public addresses of apps, which are not set up on this Hub.',
    };
  }
  const token = read('TOKEN');
  if (!token) {
    return { state: 'invalid', problem: 'The Hub is missing AGENT_HUB_PRODUCTION_MAIL_TOKEN.' };
  }
  return {
    state: 'ready',
    settings: {
      ...{ url, token, appsBase: edge.settings.appsBase },
      limits: {
        transactionalPerDay: count('DAILY_LIMIT', DEFAULT_MAIL_LIMITS.transactionalPerDay),
        announcementsPerDay: count('ANNOUNCEMENT_LIMIT', DEFAULT_MAIL_LIMITS.announcementsPerDay),
      },
    },
  };
}

/** Where the edge passes unsubscribe links on to. Null while there is no relay. */
export function unsubscribeUpstream(
  env: NodeJS.ProcessEnv = process.env,
): { host: string; port: number } | null {
  if (mailSetup(env).state !== 'ready') return null;
  const m = /^([0-9.]+):(\d+)$/.exec(env.AGENT_HUB_PRODUCTION_MAIL_UNSUBSCRIBE?.trim() ?? '');
  return m ? { host: m[1]!, port: Number(m[2]) } : null;
}

/** A second Hub has no relay and shows what its database says of the live one's. */
export function publicMail(): PublicMail | null {
  const setup = mailSetup();
  if (setup.state === 'ready') {
    const { appsBase, limits } = setup.settings;
    return { appsBase, limits };
  }
  if (setup.state === 'invalid' || !secondaryHubReason()) return null;
  const stored = getMailState('public');
  return stored ? (JSON.parse(stored) as PublicMail) : null;
}
