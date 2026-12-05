/**
 * Which debug browser sites the person lets the agent see credentials for.
 *
 * The recorder (debug-browser-capture.ts) masks Authorization, Cookie,
 * Set-Cookie, token headers and secret URL parameters in what the agent
 * reads. The person can turn that off for one site at a time, to let the
 * agent debug a login on their own app. The choice is theirs alone: it is
 * changed only from the browser toolbar's native menu, handled in Electron
 * main, after a confirmation the first time for each site. The recorder and
 * anything an agent tool reaches only get `isMasked`.
 *
 * A site is an origin (`captureSiteOf` in shared/utils/devtoolsCapture.ts):
 * scheme, host and port. localhost:3000 and localhost:5173 are different apps,
 * and app.example.com is not example.com. Every site is masked until the
 * person says otherwise, loopback included, since a local app often proxies
 * real credentials.
 *
 * Saved as JSON in the app's data folder on this machine, shared by every
 * Code mode window, and never sent to a Hub.
 */
import { EventEmitter } from 'events';
import { promises as fsp, readFileSync } from 'fs';
import path from 'path';
import { captureSiteOf } from '../shared/utils/devtoolsCapture.js';

/** The read side: all the recorder and agent tools get. */
export interface MaskingPolicy {
  /** Whether the agent sees `site`'s credentials masked. True for every site by default. */
  isMasked(site: string): boolean;
}

/** Whether `text` is a site key exactly as `captureSiteOf` writes one. */
export function isCaptureSite(text: string): boolean {
  return typeof text === 'string' && !!text && text.length <= 2048 && captureSiteOf(text) === text;
}

interface Saved {
  /** Sites the agent sees unmasked. */
  unmasked: string[];
  /** Sites whose confirmation the person already answered. */
  confirmed: string[];
}

const MAX_SITES = 500;

function siteList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((s): s is string => isCaptureSite(s as string)))].slice(
    0,
    MAX_SITES,
  );
}

/** The saved setting; without `filePath` it lives in memory only. */
export function createMaskingStore(
  filePath: string | null,
  opts: { log?: (m: string) => void } = {},
) {
  const log = opts.log ?? (() => {});
  const events = new EventEmitter();
  let cached: Saved | null = null;
  let writing: Promise<void> = Promise.resolve();

  function read(): Saved {
    if (cached) return cached;
    let parsed: Record<string, unknown> = {};
    if (filePath) {
      try {
        parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>;
      } catch {
        parsed = {};
      }
    }
    cached = { unmasked: siteList(parsed.unmasked), confirmed: siteList(parsed.confirmed) };
    return cached;
  }

  function save(next: Saved): Promise<void> {
    cached = next;
    // Every window redraws now; the file follows.
    events.emit('change');
    if (!filePath) return Promise.resolve();
    const file = filePath;
    const body = JSON.stringify(next);
    writing = writing
      .catch(() => {})
      .then(async () => {
        await fsp.mkdir(path.dirname(file), { recursive: true });
        const tmp = `${file}.tmp`;
        await fsp.writeFile(tmp, body);
        await fsp.rename(tmp, file);
      });
    return writing.catch((err: unknown) => {
      log(`[code-mode] saving masking settings failed: ${(err as Error)?.message ?? err}`);
    });
  }

  return {
    isMasked(site: string): boolean {
      return !read().unmasked.includes(site);
    },
    /** Sites the agent sees unmasked, sorted. */
    unmaskedSites(): string[] {
      return [...read().unmasked].sort();
    },
    /** The person has not yet confirmed showing this site's credentials. */
    needsConfirmation(site: string): boolean {
      return !read().confirmed.includes(site);
    },
    /** Show `site`'s credentials to the agent. Ignores anything that is not a site. */
    unmask(site: string): Promise<void> {
      if (!isCaptureSite(site)) return Promise.resolve();
      const s = read();
      if (s.unmasked.includes(site) && s.confirmed.includes(site)) return Promise.resolve();
      const add = (list: string[]) =>
        list.includes(site) ? list : [...list, site].slice(-MAX_SITES);
      return save({ unmasked: add(s.unmasked), confirmed: add(s.confirmed) });
    },
    /** Mask `site` again. */
    mask(site: string): Promise<void> {
      const s = read();
      if (!s.unmasked.includes(site)) return Promise.resolve();
      return save({ ...s, unmasked: s.unmasked.filter((x) => x !== site) });
    },
    /** Mask every site and forget the confirmations, as on a fresh install. */
    resetAll(): Promise<void> {
      const s = read();
      if (!s.unmasked.length && !s.confirmed.length) return Promise.resolve();
      return save({ unmasked: [], confirmed: [] });
    },
    onChange(listener: () => void): () => void {
      events.on('change', listener);
      return () => events.off('change', listener);
    },
  };
}

export type MaskingStore = ReturnType<typeof createMaskingStore>;

/** The confirmation shown the first time the person unmasks a site. */
export function unmaskConfirmation(site: string): { message: string; detail: string } {
  return {
    message: `Show credentials for ${site} to the agent?`,
    detail:
      'The agent will be able to read login headers, cookies and tokens for this site, and they go to your AI provider as part of its context. This stays on until you turn it back off.',
  };
}

/**
 * Unmask `site` after asking, unless the person already confirmed it once.
 * Resolves whether the site is now unmasked.
 */
export async function unmaskWithConfirmation(
  store: Pick<MaskingStore, 'needsConfirmation' | 'unmask'>,
  site: string,
  confirm: (site: string) => Promise<boolean>,
): Promise<boolean> {
  if (!isCaptureSite(site)) return false;
  if (store.needsConfirmation(site) && !(await confirm(site))) return false;
  await store.unmask(site);
  return true;
}

/** One entry of the toolbar's credentials menu, built in main from main's own state. */
export type MaskingMenuItem =
  | { type: 'separator' }
  | { type: 'label'; label: string }
  | {
      type: 'action';
      label: string;
      action: { op: 'unmask'; site: string } | { op: 'mask'; site: string } | { op: 'resetAll' };
    };

/** The menu for the active tab's `site` (null when the tab has no web page). */
export function maskingMenuItems(
  site: string | null,
  store: Pick<MaskingStore, 'isMasked' | 'unmaskedSites'>,
): MaskingMenuItem[] {
  const items: MaskingMenuItem[] = [];
  if (site) {
    const masked = store.isMasked(site);
    items.push({
      type: 'label',
      label: masked
        ? `Credentials for ${site} are hidden from the agent`
        : `The agent can read credentials for ${site}`,
    });
    items.push(
      masked
        ? {
            type: 'action',
            label: 'Show credentials to the agent...',
            action: { op: 'unmask', site },
          }
        : {
            type: 'action',
            label: 'Hide credentials from the agent',
            action: { op: 'mask', site },
          },
    );
  } else {
    items.push({ type: 'label', label: 'Open a page to choose for its site' });
  }
  items.push({ type: 'separator' });
  const sites = store.unmaskedSites();
  if (!sites.length) {
    items.push({ type: 'label', label: 'Credentials are hidden on every site' });
    return items;
  }
  items.push({ type: 'label', label: 'Sites showing credentials to the agent' });
  for (const s of sites) {
    items.push({ type: 'action', label: `Hide for ${s}`, action: { op: 'mask', site: s } });
  }
  items.push({ type: 'separator' });
  items.push({ type: 'action', label: 'Reset all', action: { op: 'resetAll' } });
  return items;
}
