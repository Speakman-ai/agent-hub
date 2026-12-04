/**
 * Bring-your-own-key AI provider settings for the editor features.
 *
 * Two files under the data dir:
 *   ai-providers.json      metadata only (masked prefix, models, defaults)
 *   ai-provider-keys.json  key ref -> { provider, origin, base64 ciphertext }
 *
 * The index is the commit point. Every saved key gets a fresh ref, written
 * next to the old one before the index points at it, so a failed or
 * interrupted save leaves the previous endpoint with its own key. Each
 * ciphertext also records the origin it was saved for, and revealKey refuses
 * a key whose origin does not match the endpoint in the index.
 *
 * Keys are only ever written encrypted. Without a secure OS store every save
 * is refused; there is no plaintext fallback. Decrypting is `revealKey`, which
 * only ai-provider-auth.ts calls (a test holds that line).
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  AI_PROVIDER_IDS,
  AI_PURPOSES,
  sameOrigin,
  validateCustomBaseUrl,
  type AiProviderDefaults,
  type AiProviderId,
  type AiProviderModels,
  type AiProvidersState,
  type AiProviderTestResult,
  type AiProviderView,
  type AiPurpose,
} from '../shared/utils/aiProviders.js';
import {
  hasSecureStorage,
  KEY_PREFIX_LENGTH,
  KEYSTORE_UNAVAILABLE_MESSAGE,
  KeystoreUnavailableError,
  readJson,
  writeAtomic,
  type KeyCipher,
} from './key-cipher.js';

export class AiProviderInputError extends Error {
  readonly code = 'invalid_input';
}

interface StoredProvider {
  /**
   * Changes on every save. Work that started on one saved configuration (a
   * Test in flight, headers handed to the gateway) checks it before writing
   * results or decrypting, so it never lands on a replacement.
   */
  revision?: string;
  /** Entry in the keys file holding this provider's ciphertext. */
  keyRef: string | null;
  keyPrefix: string | null;
  savedAt: string;
  baseUrl: string | null;
  displayName: string | null;
  lastTest: AiProviderTestResult | null;
  models: AiProviderModels;
}

interface StoredKey {
  provider: AiProviderId;
  /** Origin of the endpoint the key was saved for; null for the built-in providers. */
  origin: string | null;
  ciphertext: string;
}

function originOf(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

interface StoredIndex {
  providers: Partial<Record<AiProviderId, StoredProvider>>;
  defaults: AiProviderDefaults;
}

const MAX_KEY_LENGTH = 4096;
const MAX_MODEL_LENGTH = 200;
const MAX_NAME_LENGTH = 80;

/**
 * At most KEY_PREFIX_LENGTH characters and never more than a quarter of the
 * key, so a short key from a custom endpoint is not mostly revealed.
 */
export function maskedKeyPrefix(key: string): string {
  return key.slice(0, Math.min(KEY_PREFIX_LENGTH, Math.floor(key.length / 4)));
}

function cleanKey(raw: unknown): string {
  const key = typeof raw === 'string' ? raw.trim() : '';
  if (key.length < 8) throw new AiProviderInputError('Enter the full API key.');
  if (key.length > MAX_KEY_LENGTH) throw new AiProviderInputError('That key is too long.');
  if (/[\s\p{Cc}]/u.test(key)) {
    throw new AiProviderInputError('API keys cannot contain spaces or line breaks.');
  }
  return key;
}

/** A model id typed or picked by the user; null clears it. */
export function cleanModelId(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string') throw new AiProviderInputError('Model must be text.');
  const model = raw.trim();
  if (!model) return null;
  if (model.length > MAX_MODEL_LENGTH || /[\s\p{Cc}]/u.test(model)) {
    throw new AiProviderInputError('That model name is not valid.');
  }
  return model;
}

function emptyIndex(): StoredIndex {
  return { providers: {}, defaults: { completion: null, edit: null } };
}

export function createAiProviderStore(
  dir: string,
  cipher: KeyCipher,
  opts: { now?: () => Date; write?: (file: string, contents: string) => void } = {},
) {
  const now = opts.now ?? (() => new Date());
  const write = opts.write ?? writeAtomic;
  const indexPath = path.join(dir, 'ai-providers.json');
  const keysPath = path.join(dir, 'ai-provider-keys.json');

  function readIndex(): StoredIndex {
    const raw = readJson<Partial<StoredIndex>>(indexPath, emptyIndex());
    const index = emptyIndex();
    for (const id of AI_PROVIDER_IDS) {
      const p = raw.providers?.[id];
      if (p && typeof p === 'object') index.providers[id] = p;
    }
    for (const purpose of AI_PURPOSES) {
      const d = raw.defaults?.[purpose];
      index.defaults[purpose] = d && index.providers[d] ? d : null;
    }
    return index;
  }
  const listeners = new Set<() => void>();
  // Every saved change ends with an index write, so listeners hear about each one.
  const writeIndex = (index: StoredIndex) => {
    write(indexPath, JSON.stringify(index, null, 2) + '\n');
    for (const l of [...listeners]) {
      try {
        l();
      } catch {
        // A listener's failure must not fail the save.
      }
    }
  };
  const readKeys = () => readJson<Record<string, StoredKey>>(keysPath, {});
  const writeKeys = (keys: Record<string, StoredKey>) =>
    write(keysPath, JSON.stringify(keys, null, 2) + '\n');

  /** Drop ciphertexts the committed index no longer references. Best effort. */
  function pruneKeys(index: StoredIndex): void {
    try {
      const live = new Set(
        Object.values(index.providers)
          .map((p) => p?.keyRef)
          .filter((ref): ref is string => !!ref),
      );
      const keys = readKeys();
      const stale = Object.keys(keys).filter((ref) => !live.has(ref));
      if (stale.length === 0) return;
      for (const ref of stale) delete keys[ref];
      writeKeys(keys);
    } catch {
      // An orphan ciphertext is unreachable and is pruned on the next write.
    }
  }

  function view(id: AiProviderId, p: StoredProvider | undefined): AiProviderView {
    return {
      id,
      configured: !!p,
      keyPrefix: p?.keyPrefix ?? null,
      savedAt: p?.savedAt ?? null,
      baseUrl: p?.baseUrl ?? null,
      displayName: p?.displayName ?? null,
      lastTest: p?.lastTest ?? null,
      models: { completion: p?.models?.completion ?? null, edit: p?.models?.edit ?? null },
    };
  }

  function available(): boolean {
    return hasSecureStorage(cipher);
  }

  function state(): AiProvidersState {
    const index = readIndex();
    const ok = available();
    return {
      available: ok,
      unavailableReason: ok ? null : KEYSTORE_UNAVAILABLE_MESSAGE,
      providers: AI_PROVIDER_IDS.map((id) => view(id, index.providers[id])),
      defaults: index.defaults,
    };
  }

  function get(id: AiProviderId): AiProviderView {
    return view(id, readIndex().providers[id]);
  }

  /**
   * Save a key (and for the custom endpoint its URL and name). The first
   * provider saved becomes the default for any purpose that has none.
   */
  function save(input: {
    provider: AiProviderId;
    key?: unknown;
    baseUrl?: unknown;
    displayName?: unknown;
  }): AiProviderView {
    if (!available()) throw new KeystoreUnavailableError();
    const id = input.provider;
    const index = readIndex();
    const existing = index.providers[id];
    const keyGiven = typeof input.key === 'string' && input.key.trim() !== '';
    const key = keyGiven ? cleanKey(input.key) : null;

    let baseUrl: string | null = null;
    let displayName: string | null = null;
    if (id === 'custom') {
      const check = validateCustomBaseUrl(input.baseUrl ?? existing?.baseUrl);
      if (!check.ok) throw new AiProviderInputError(check.error);
      baseUrl = check.url;
      const name = typeof input.displayName === 'string' ? input.displayName.trim() : '';
      displayName = name ? name.slice(0, MAX_NAME_LENGTH) : (existing?.displayName ?? null);
    } else if (!key) {
      throw new AiProviderInputError('Enter the API key.');
    }

    // A saved custom key belongs to the endpoint origin it was saved for; a
    // new origin keeps it only when the user types it again.
    const keepOldKey = id !== 'custom' || sameOrigin(baseUrl, existing?.baseUrl);
    let keyRef = keepOldKey ? (existing?.keyRef ?? null) : null;
    if (key) {
      keyRef = randomUUID();
      const keys = readKeys();
      keys[keyRef] = {
        provider: id,
        origin: id === 'custom' ? originOf(baseUrl) : null,
        ciphertext: cipher.encryptString(key).toString('base64'),
      };
      writeKeys(keys);
    }
    const record: StoredProvider = {
      revision: randomUUID(),
      keyRef,
      keyPrefix: !keyRef ? null : key ? maskedKeyPrefix(key) : (existing?.keyPrefix ?? null),
      savedAt: now().toISOString(),
      baseUrl,
      displayName,
      // A new key or URL has not been tested yet.
      lastTest: key || baseUrl !== existing?.baseUrl ? null : (existing?.lastTest ?? null),
      models: existing?.models ?? { completion: null, edit: null },
    };
    // Only the first provider saved fills the defaults; after that a null
    // default is the user's explicit None and later saves leave it alone.
    const firstSetup = Object.keys(index.providers).length === 0;
    index.providers[id] = record;
    if (firstSetup) {
      for (const purpose of AI_PURPOSES) index.defaults[purpose] = id;
    }
    writeIndex(index);
    pruneKeys(index);
    return view(id, record);
  }

  function remove(id: AiProviderId): boolean {
    const index = readIndex();
    if (!index.providers[id]) return false;
    delete index.providers[id];
    for (const purpose of AI_PURPOSES) {
      if (index.defaults[purpose] === id) index.defaults[purpose] = null;
    }
    writeIndex(index);
    pruneKeys(index);
    return true;
  }

  /** Revision of the saved configuration, or null when the provider is not saved. */
  function revisionOf(id: AiProviderId): string | null {
    const p = readIndex().providers[id];
    return p ? (p.revision ?? '') : null;
  }

  /** `expectedRevision` makes the change a no-op (null) when the provider was saved again since. */
  function update(
    id: AiProviderId,
    change: (p: StoredProvider) => void,
    expectedRevision?: string,
  ): AiProviderView | null {
    const index = readIndex();
    const p = index.providers[id];
    if (!p) return null;
    if (expectedRevision !== undefined && (p.revision ?? '') !== expectedRevision) return null;
    change(p);
    writeIndex(index);
    return view(id, p);
  }

  function setModels(
    id: AiProviderId,
    models: Partial<Record<AiPurpose, unknown>>,
    expectedRevision?: string,
  ) {
    const clean: Partial<AiProviderModels> = {};
    for (const purpose of AI_PURPOSES) {
      if (purpose in models) clean[purpose] = cleanModelId(models[purpose]);
    }
    return update(
      id,
      (p) => {
        p.models = { ...p.models, ...clean };
      },
      expectedRevision,
    );
  }

  function recordTest(id: AiProviderId, result: AiProviderTestResult, expectedRevision?: string) {
    return update(
      id,
      (p) => {
        p.lastTest = result;
      },
      expectedRevision,
    );
  }

  function setDefaults(defaults: Partial<Record<AiPurpose, AiProviderId | null>>) {
    const index = readIndex();
    for (const purpose of AI_PURPOSES) {
      if (!(purpose in defaults)) continue;
      const id = defaults[purpose] ?? null;
      if (id && !index.providers[id]) {
        throw new AiProviderInputError('Save that provider before making it a default.');
      }
      index.defaults[purpose] = id;
    }
    writeIndex(index);
    return index.defaults;
  }

  function defaults(): AiProviderDefaults {
    return readIndex().defaults;
  }

  /**
   * Plaintext key, or null when none is saved or (with `expectedRevision`)
   * the provider was saved again since. Only ai-provider-auth.ts may call this.
   */
  function revealKey(id: AiProviderId, expectedRevision?: string): string | null {
    const record = readIndex().providers[id];
    if (!record?.keyRef) return null;
    if (expectedRevision !== undefined && (record.revision ?? '') !== expectedRevision) return null;
    const entry = readKeys()[record.keyRef];
    if (!entry || entry.provider !== id || typeof entry.ciphertext !== 'string') return null;
    const expectedOrigin = id === 'custom' ? originOf(record.baseUrl) : null;
    if (entry.origin !== expectedOrigin) return null;
    if (!cipher.isEncryptionAvailable()) throw new KeystoreUnavailableError();
    return cipher.decryptString(Buffer.from(entry.ciphertext, 'base64'));
  }

  /** Called after every saved change; returns an unsubscribe. */
  function onChange(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  return {
    available,
    onChange,
    revisionOf,
    state,
    get,
    save,
    remove,
    setModels,
    recordTest,
    setDefaults,
    defaults,
    revealKey,
    indexPath,
    keysPath,
  };
}

export type AiProviderStore = ReturnType<typeof createAiProviderStore>;
