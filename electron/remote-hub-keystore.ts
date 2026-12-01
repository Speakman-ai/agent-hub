/**
 * Credentials the local server uses to call remote Hubs as the user.
 *
 * Two files under the data dir:
 *   remote-hubs.json      metadata only (url, who, status); safe to read
 *   remote-hub-keys.json  id -> base64 ciphertext from Electron safeStorage
 *
 * The personal `ahub_` key is only ever written encrypted. When the OS gives
 * us no encryption backend (safeStorage.isEncryptionAvailable() is false,
 * e.g. Linux without a keyring) we refuse to store it rather than fall back
 * to plaintext.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export interface KeyCipher {
  isEncryptionAvailable(): boolean;
  encryptString(plain: string): Buffer;
  decryptString(encrypted: Buffer): string;
  /**
   * Linux only (Electron safeStorage): the backend in use. `basic_text`
   * encrypts with a hardcoded password, so it protects nothing.
   */
  getSelectedStorageBackend?(): string;
}

/** Backends that do not give us an OS-protected secret. */
const INSECURE_BACKENDS = new Set(['basic_text', 'unknown']);

/** True when the cipher is backed by a real OS secret store. */
export function hasSecureStorage(cipher: KeyCipher): boolean {
  if (!cipher.isEncryptionAvailable()) return false;
  if (typeof cipher.getSelectedStorageBackend !== 'function') return true;
  try {
    return !INSECURE_BACKENDS.has(cipher.getSelectedStorageBackend());
  } catch {
    return false;
  }
}

export type RemoteHubStatus = 'ok' | 'signed_out' | 'unreachable';

export interface RemoteHubUser {
  id: string;
  email: string | null;
  username: string | null;
}

export interface RemoteHubRecord {
  id: string;
  url: string;
  label: string;
  /** Remote id of the key, when known; set for keys this app minted. */
  keyId: string | null;
  /** First characters of the key (as shown in the Hub's key list). */
  keyPrefix: string;
  /** True when this app minted the key, so Remove may revoke it remotely. */
  mintedByUs: boolean;
  user: RemoteHubUser | null;
  addedAt: string;
  lastVerifiedAt: string | null;
  status: RemoteHubStatus;
  statusMessage: string | null;
}

export class KeystoreUnavailableError extends Error {
  readonly code = 'keystore_unavailable';
  constructor() {
    super(
      'This computer has no secure credential storage available, so the key was not saved. On Linux, install and unlock a keyring (GNOME Keyring or KWallet) and try again.',
    );
  }
}

export const KEY_PREFIX_LENGTH = 12;

function writeAtomic(file: string, contents: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, contents, { mode: 0o600 });
  renameSync(tmp, file);
}

function readJson<T>(file: string, fallback: T): T {
  try {
    if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {}
  return fallback;
}

export interface AddRemoteHubInput {
  url: string;
  label?: string;
  key: string;
  keyId?: string | null;
  mintedByUs?: boolean;
  user: RemoteHubUser | null;
  verifiedAt?: string;
}

/**
 * Write order keeps a working credential through any single failed write:
 * remote-hubs.json is the commit point. A new ciphertext is written next to
 * the old one first, then the index is swapped, and only then are
 * ciphertexts the index no longer references pruned. A crash or failed write
 * at any step leaves the previous index with its key intact, plus at worst an
 * orphan ciphertext that the next successful write removes.
 */
export function createRemoteHubKeystore(
  dir: string,
  cipher: KeyCipher,
  opts: { now?: () => Date; write?: (file: string, contents: string) => void } = {},
) {
  const now = opts.now ?? (() => new Date());
  const write = opts.write ?? writeAtomic;
  const indexPath = path.join(dir, 'remote-hubs.json');
  const keysPath = path.join(dir, 'remote-hub-keys.json');

  const readIndex = () => readJson<RemoteHubRecord[]>(indexPath, []).filter((r) => r && r.id);
  const writeIndex = (hubs: RemoteHubRecord[]) =>
    write(indexPath, JSON.stringify(hubs, null, 2) + '\n');
  const readKeys = () => readJson<Record<string, string>>(keysPath, {});
  const writeKeys = (keys: Record<string, string>) =>
    write(keysPath, JSON.stringify(keys, null, 2) + '\n');

  /** Drop ciphertexts the committed index no longer references. Best effort. */
  function pruneKeys(hubs: RemoteHubRecord[]): void {
    try {
      const live = new Set(hubs.map((h) => h.id));
      const keys = readKeys();
      const stale = Object.keys(keys).filter((id) => !live.has(id));
      if (stale.length === 0) return;
      for (const id of stale) delete keys[id];
      writeKeys(keys);
    } catch {
      // An orphan ciphertext is unreachable and is pruned on the next write.
    }
  }

  function list(): RemoteHubRecord[] {
    return readIndex();
  }

  function find(idOrUrl: string): RemoteHubRecord | null {
    return readIndex().find((h) => h.id === idOrUrl || h.url === idOrUrl) ?? null;
  }

  /** Store a hub and its key. Replaces an existing entry for the same url. */
  function add(input: AddRemoteHubInput): {
    hub: RemoteHubRecord;
    replaced: RemoteHubRecord | null;
  } {
    if (!hasSecureStorage(cipher)) throw new KeystoreUnavailableError();
    const encrypted = cipher.encryptString(input.key).toString('base64');
    const hubs = readIndex();
    const replaced = hubs.find((h) => h.url === input.url) ?? null;
    const stamp = now().toISOString();
    const hub: RemoteHubRecord = {
      id: randomUUID(),
      url: input.url,
      label: input.label?.trim() || new URL(input.url).host,
      keyId: input.keyId ?? null,
      keyPrefix: input.key.slice(0, KEY_PREFIX_LENGTH),
      mintedByUs: !!input.mintedByUs,
      user: input.user,
      addedAt: stamp,
      lastVerifiedAt: input.verifiedAt ?? stamp,
      status: 'ok',
      statusMessage: null,
    };
    const keys = readKeys();
    keys[hub.id] = encrypted;
    writeKeys(keys);
    const next = [...hubs.filter((h) => h.url !== input.url), hub];
    writeIndex(next);
    pruneKeys(next);
    return { hub, replaced };
  }

  /** Decrypted key for a hub, or null when the hub is unknown. */
  function getKey(idOrUrl: string): string | null {
    const hub = find(idOrUrl);
    if (!hub) return null;
    const encrypted = readKeys()[hub.id];
    if (!encrypted) return null;
    if (!cipher.isEncryptionAvailable()) throw new KeystoreUnavailableError();
    return cipher.decryptString(Buffer.from(encrypted, 'base64'));
  }

  function setStatus(
    idOrUrl: string,
    status: RemoteHubStatus,
    opts: { message?: string | null; verified?: boolean; user?: RemoteHubUser | null } = {},
  ): RemoteHubRecord | null {
    const hubs = readIndex();
    const hub = hubs.find((h) => h.id === idOrUrl || h.url === idOrUrl);
    if (!hub) return null;
    hub.status = status;
    hub.statusMessage = opts.message ?? null;
    if (opts.verified) hub.lastVerifiedAt = now().toISOString();
    if (opts.user) hub.user = opts.user;
    writeIndex(hubs);
    return hub;
  }

  function remove(idOrUrl: string): RemoteHubRecord | null {
    const hubs = readIndex();
    const hub = hubs.find((h) => h.id === idOrUrl || h.url === idOrUrl);
    if (!hub) return null;
    const next = hubs.filter((h) => h.id !== hub.id);
    writeIndex(next);
    pruneKeys(next);
    return hub;
  }

  return { list, find, add, getKey, setStatus, remove, indexPath, keysPath };
}

export type RemoteHubKeystore = ReturnType<typeof createRemoteHubKeystore>;
