import { hubHost } from '@shared/utils/projectSwitcher';
import { api, type RemoteHubWire } from './api';
import { normalizeHubUrl } from './addProjectFromHub';
import { clearHubSignedOut, noteRemoteHubsUpdated } from './hubGatewayStatus';
import { noteProjectChoice } from './startupHubProject';

/**
 * Desktop Hub sign-ins, one per Hub URL. The project picker's Sign in, picking
 * a project of a signed-out Hub, and a gateway request answered `hub_auth` all
 * go through here, so a Hub never has two login windows or two prompts open,
 * however many requests fail at once.
 */

/** Why a sign-in was asked for. Only `hub_auth` comes from the app, not the person. */
export type HubSignInReason = 'user' | 'select' | 'hub_auth';

export interface HubSignInEntry {
  /** Normalized Hub URL. */
  key: string;
  url: string;
  label: string;
  /** `confirm`: waiting for the person to start the login (a `hub_auth` prompt). */
  phase: 'confirm' | 'signing_in' | 'error';
  error: string | null;
  /** Shown as a dialog. A sign-in started from the picker header shows its progress there. */
  prompt: boolean;
}

export type HubSignInResult = { status: 'signed_in'; hub: RemoteHubWire } | { status: 'cancelled' };

interface Pending {
  entry: HubSignInEntry;
  savedLabel: string | null;
  waiters: Array<(result: HubSignInResult) => void>;
}

const pending = new Map<string, Pending>();
// A login keeps running after its prompt is cancelled (its window is
// Electron's); a new request for the Hub joins it instead of opening another.
const inFlight = new Map<string, Promise<RemoteHubWire>>();
// Hubs whose prompt the person cancelled: `hub_auth` failures stay quiet
// until they ask to sign in again.
const suppressed = new Set<string>();
const listeners = new Set<() => void>();
let snapshot: HubSignInEntry[] = [];

function emit(): void {
  snapshot = [...pending.values()].map((p) => p.entry);
  for (const l of listeners) l();
}

export function subscribeHubSignIns(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Every open sign-in; a new array after each change. */
export function hubSignInEntries(): HubSignInEntry[] {
  return snapshot;
}

export function hubSignInKey(url: string): string {
  return normalizeHubUrl(url) ?? url.trim().toLowerCase();
}

export function hubSignInEntry(url: string): HubSignInEntry | null {
  return pending.get(hubSignInKey(url))?.entry ?? null;
}

function update(key: string, patch: Partial<HubSignInEntry>): void {
  const p = pending.get(key);
  if (!p) return;
  p.entry = { ...p.entry, ...patch };
  emit();
}

function settle(key: string, result: HubSignInResult): void {
  const p = pending.get(key);
  if (!p) return;
  pending.delete(key);
  emit();
  for (const w of p.waiters) w(result);
}

function errorText(err: unknown): string {
  return err instanceof Error && err.message ? err.message : 'Could not sign in to the Hub';
}

function startLogin(key: string): void {
  const p = pending.get(key);
  if (!p) return;
  update(key, { phase: 'signing_in', error: null });
  let login = inFlight.get(key);
  if (!login) {
    const { url } = p.entry;
    const label = p.savedLabel;
    login = api.addRemoteHub({ source: 'login', url, ...(label ? { label } : {}) }).then((res) => {
      suppressed.delete(key);
      clearHubSignedOut(hubHost(res.hub.url) ?? hubHost(url));
      noteRemoteHubsUpdated();
      return res.hub;
    });
    inFlight.set(key, login);
    const done = () => {
      if (inFlight.get(key) === login) inFlight.delete(key);
    };
    login.then(done, done);
  }
  login.then(
    (hub) => settle(key, { status: 'signed_in', hub }),
    (err) => {
      if (!pending.has(key)) return;
      // Closing the Hub's sign-in window is the same as Cancel.
      if ((err as { code?: string })?.code === 'cancelled') {
        cancelHubSignIn(key);
        return;
      }
      update(key, { phase: 'error', error: errorText(err) });
    },
  );
}

/**
 * Ask for a sign-in to the Hub at `url`. A sign-in already open for that Hub
 * is joined, not repeated. Resolves when the Hub is signed in or the person
 * cancels; a failed login stays open with its error so it can be retried.
 */
export function requestHubSignIn(opts: {
  url: string;
  reason: HubSignInReason;
  /** The saved sign-in's label: shown, and kept on the new sign-in. */
  savedLabel?: string | null;
  /** Shown when there is no saved label; defaults to the host. */
  label?: string | null;
}): Promise<HubSignInResult> {
  const key = hubSignInKey(opts.url);
  const fromPerson = opts.reason !== 'hub_auth';
  if (!fromPerson && suppressed.has(key)) return Promise.resolve({ status: 'cancelled' });
  if (fromPerson) suppressed.delete(key);

  return new Promise<HubSignInResult>((resolve) => {
    const existing = pending.get(key);
    if (existing) {
      existing.waiters.push(resolve);
      if (opts.reason === 'select' && !existing.entry.prompt) update(key, { prompt: true });
      if (fromPerson && existing.entry.phase !== 'signing_in') startLogin(key);
      return;
    }
    const savedLabel = opts.savedLabel?.trim() || null;
    pending.set(key, {
      entry: {
        key,
        url: opts.url,
        label: savedLabel || opts.label?.trim() || hubHost(opts.url) || opts.url,
        phase: fromPerson || inFlight.has(key) ? 'signing_in' : 'confirm',
        error: null,
        prompt: opts.reason !== 'user',
      },
      savedLabel,
      waiters: [resolve],
    });
    emit();
    if (fromPerson || inFlight.has(key)) startLogin(key);
  });
}

/** The person chose Sign in on a `hub_auth` prompt, or Try again after an error. */
export function startHubSignIn(key: string): void {
  if (!pending.has(key)) return;
  suppressed.delete(key);
  startLogin(key);
}

/** Close the prompt. The current project stays; `hub_auth` prompts for this Hub stay quiet. */
export function cancelHubSignIn(key: string): void {
  if (!pending.has(key)) return;
  suppressed.add(key);
  // Cancel is a choice to keep the current project: the pending launch
  // project is forgotten and a launch choice or open still in flight is void,
  // even if a login still running completes later.
  noteProjectChoice();
  settle(key, { status: 'cancelled' });
}

export function resetHubSignInsForTest(): void {
  pending.clear();
  inFlight.clear();
  suppressed.clear();
  emit();
}
