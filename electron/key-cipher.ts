/**
 * Secrets the desktop app keeps on disk (remote Hub keys, AI provider keys)
 * are encrypted with Electron safeStorage. Stores take a KeyCipher so tests
 * can swap in a fake; main builds the real one with safeStorageCipher().
 */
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

/** The slice of Electron's safeStorage a KeyCipher needs. */
export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plain: string): Buffer;
  decryptString(encrypted: Buffer): string;
  getSelectedStorageBackend?(): string;
}

/** Wrap Electron safeStorage. Only Linux exposes the backend; elsewhere the OS keychain is used. */
export function safeStorageCipher(storage: SafeStorageLike, platform: string): KeyCipher {
  return {
    isEncryptionAvailable: () => storage.isEncryptionAvailable(),
    encryptString: (plain) => storage.encryptString(plain),
    decryptString: (encrypted) => storage.decryptString(encrypted),
    ...(platform === 'linux' && typeof storage.getSelectedStorageBackend === 'function'
      ? { getSelectedStorageBackend: () => storage.getSelectedStorageBackend!() }
      : {}),
  };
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

export const KEYSTORE_UNAVAILABLE_MESSAGE =
  'This computer has no secure credential storage available, so the key was not saved. On Linux, install and unlock a keyring (GNOME Keyring or KWallet) and try again.';

export class KeystoreUnavailableError extends Error {
  readonly code = 'keystore_unavailable';
  constructor() {
    super(KEYSTORE_UNAVAILABLE_MESSAGE);
  }
}

export const KEY_PREFIX_LENGTH = 12;

/** Owner-only file, replaced in one rename so a crash never leaves half a file. */
export function writeAtomic(file: string, contents: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, contents, { mode: 0o600 });
  renameSync(tmp, file);
}

export function readJson<T>(file: string, fallback: T): T {
  try {
    if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {}
  return fallback;
}
