/** What the extension keeps in `chrome.storage.local`. */
import type { HubSettings } from './hub-connection.js';

export interface StoredSettings {
  hubUrl?: string;
  apiKey?: string;
  keyId?: string | null;
  browserId?: string;
}

export interface StorageAreaLike {
  get(keys: string[] | string | null): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string[] | string): Promise<void>;
}

const KEYS = ['hubUrl', 'apiKey', 'keyId', 'browserId'];

export async function readSettings(area: StorageAreaLike): Promise<StoredSettings> {
  return (await area.get(KEYS)) as StoredSettings;
}

/** The browser id is made once per install and kept across sign-ins. */
export async function browserIdOf(area: StorageAreaLike, makeId: () => string): Promise<string> {
  const s = await readSettings(area);
  if (s.browserId) return s.browserId;
  const browserId = makeId();
  await area.set({ browserId });
  return browserId;
}

export async function hubSettings(
  area: StorageAreaLike,
  makeId: () => string,
): Promise<HubSettings | null> {
  const s = await readSettings(area);
  if (!s.hubUrl || !s.apiKey) return null;
  return { hubUrl: s.hubUrl, apiKey: s.apiKey, browserId: await browserIdOf(area, makeId) };
}

export async function saveSignIn(
  area: StorageAreaLike,
  key: { hubUrl: string; apiKey: string; keyId: string | null },
): Promise<void> {
  await area.set({ hubUrl: key.hubUrl, apiKey: key.apiKey, keyId: key.keyId });
}

export async function clearSignIn(area: StorageAreaLike): Promise<void> {
  await area.remove(['apiKey', 'keyId']);
}
