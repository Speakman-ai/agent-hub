import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  createRemoteHubKeystore,
  KeystoreUnavailableError,
  type KeyCipher,
} from './remote-hub-keystore.js';

const KEY = 'ahub_supersecretvalue0123456789';

/** Reversible stand-in for safeStorage that never yields the plaintext bytes. */
function fakeCipher(available = true): KeyCipher & { calls: number } {
  const c = {
    calls: 0,
    isEncryptionAvailable: () => available,
    encryptString(plain: string) {
      c.calls += 1;
      return Buffer.from(`enc:${Buffer.from(plain).toString('hex')}`);
    },
    decryptString(buf: Buffer) {
      const s = buf.toString();
      if (!s.startsWith('enc:')) throw new Error('not ours');
      return Buffer.from(s.slice(4), 'hex').toString();
    },
  };
  return c;
}

const user = { id: 'u1', email: 'dev@example.com', username: 'dev@example.com' };

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'remote-hubs-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('remote hub keystore', () => {
  it('lists a Hub as signed out with no key, and a later sign-in replaces it', () => {
    const store = createRemoteHubKeystore(dir, fakeCipher(false));
    const placeholder = store.addSignedOut({
      url: 'https://hub.example.com',
      message: 'Sign in again.',
    });
    expect(placeholder).toMatchObject({ status: 'signed_out', statusMessage: 'Sign in again.' });
    expect(store.getKey(placeholder.id)).toBeNull();
    expect(store.addSignedOut({ url: 'https://hub.example.com', message: 'x' }).id).toBe(
      placeholder.id,
    );
    const signedIn = createRemoteHubKeystore(dir, fakeCipher()).add({
      url: 'https://hub.example.com',
      key: KEY,
      user,
    });
    expect(store.list()).toEqual([expect.objectContaining({ id: signedIn.hub.id, status: 'ok' })]);
  });

  it('encrypts the key on write and decrypts it on read', () => {
    const cipher = fakeCipher();
    const store = createRemoteHubKeystore(dir, cipher);
    const { hub } = store.add({ url: 'https://hub.example.com', key: KEY, user });
    expect(cipher.calls).toBe(1);
    expect(readFileSync(store.keysPath, 'utf8')).not.toContain(KEY);
    expect(store.getKey(hub.id)).toBe(KEY);
    expect(store.getKey('https://hub.example.com')).toBe(KEY);
  });

  it('never writes the key into the index', () => {
    const store = createRemoteHubKeystore(dir, fakeCipher());
    const { hub } = store.add({ url: 'https://hub.example.com', key: KEY, user });
    const index = readFileSync(store.indexPath, 'utf8');
    expect(index).not.toContain(KEY);
    expect(index).toContain('https://hub.example.com');
    expect(hub.keyPrefix).toBe(KEY.slice(0, 12));
    expect(JSON.stringify(store.list())).not.toContain(KEY);
  });

  it('writes both files owner-only', () => {
    if (process.platform === 'win32') return;
    const store = createRemoteHubKeystore(dir, fakeCipher());
    store.add({ url: 'https://hub.example.com', key: KEY, user });
    expect(statSync(store.keysPath).mode & 0o777).toBe(0o600);
    expect(statSync(store.indexPath).mode & 0o777).toBe(0o600);
  });

  it('refuses to store when encryption is unavailable, with no plaintext fallback', () => {
    const store = createRemoteHubKeystore(dir, fakeCipher(false));
    expect(() => store.add({ url: 'https://hub.example.com', key: KEY, user })).toThrow(
      KeystoreUnavailableError,
    );
    expect(store.list()).toEqual([]);
    expect(() => statSync(store.keysPath)).toThrow();
  });

  it('refuses the Linux basic_text backend, which uses a hardcoded password', () => {
    const cipher = { ...fakeCipher(), getSelectedStorageBackend: () => 'basic_text' };
    const store = createRemoteHubKeystore(dir, cipher);
    expect(() => store.add({ url: 'https://hub.example.com', key: KEY, user })).toThrow(
      KeystoreUnavailableError,
    );
    expect(() => statSync(store.keysPath)).toThrow();
  });

  it('accepts an OS-backed Linux secret store', () => {
    const cipher = { ...fakeCipher(), getSelectedStorageBackend: () => 'gnome_libsecret' };
    const store = createRemoteHubKeystore(dir, cipher);
    const { hub } = store.add({ url: 'https://hub.example.com', key: KEY, user });
    expect(store.getKey(hub.id)).toBe(KEY);
  });

  it('replaces an existing entry for the same url and reports it', () => {
    const store = createRemoteHubKeystore(dir, fakeCipher());
    const first = store.add({ url: 'https://hub.example.com', key: KEY, user }).hub;
    const second = store.add({ url: 'https://hub.example.com', key: `${KEY}2`, user });
    expect(second.replaced?.id).toBe(first.id);
    expect(store.list()).toHaveLength(1);
    expect(store.getKey(first.id)).toBeNull();
    expect(store.getKey(second.hub.id)).toBe(`${KEY}2`);
  });

  it('keeps the previous Hub usable when the index write fails during a replace', () => {
    const real = createRemoteHubKeystore(dir, fakeCipher());
    const { hub: first } = real.add({ url: 'https://hub.example.com', key: KEY, user });

    let failIndex = true;
    const store = createRemoteHubKeystore(dir, fakeCipher(), {
      write: (file, contents) => {
        if (failIndex && file === real.indexPath) throw new Error('disk full');
        writeFileSync(file, contents, { mode: 0o600 });
      },
    });
    expect(() => store.add({ url: 'https://hub.example.com', key: `${KEY}2`, user })).toThrow(
      'disk full',
    );
    expect(store.list().map((h) => h.id)).toEqual([first.id]);
    expect(store.getKey(first.id)).toBe(KEY);

    // The orphan ciphertext from the failed add is pruned by the next commit.
    failIndex = false;
    const { hub: second } = store.add({ url: 'https://hub.example.com', key: `${KEY}3`, user });
    expect(Object.keys(JSON.parse(readFileSync(store.keysPath, 'utf8')))).toEqual([second.id]);
  });

  it('keeps the Hub when the index write fails during remove', () => {
    const real = createRemoteHubKeystore(dir, fakeCipher());
    const { hub } = real.add({ url: 'https://hub.example.com', key: KEY, user });
    const store = createRemoteHubKeystore(dir, fakeCipher(), {
      write: (file) => {
        if (file === real.indexPath) throw new Error('disk full');
      },
    });
    expect(() => store.remove(hub.id)).toThrow('disk full');
    expect(real.getKey(hub.id)).toBe(KEY);
  });

  it('tracks status and removes the key with the hub', () => {
    const store = createRemoteHubKeystore(dir, fakeCipher());
    const { hub } = store.add({ url: 'https://hub.example.com', key: KEY, user });
    store.setStatus(hub.id, 'signed_out', { message: 'revoked' });
    expect(store.find(hub.id)).toMatchObject({ status: 'signed_out', statusMessage: 'revoked' });
    expect(store.remove(hub.id)?.id).toBe(hub.id);
    expect(store.list()).toEqual([]);
    expect(readFileSync(store.keysPath, 'utf8')).not.toContain('enc:');
  });
});
