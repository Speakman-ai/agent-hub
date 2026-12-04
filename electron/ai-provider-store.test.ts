import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAiProviderStore, maskedKeyPrefix } from './ai-provider-store.js';
import { KeystoreUnavailableError, safeStorageCipher, writeAtomic } from './key-cipher.js';
import { fakeCipher } from './test/fake-key-cipher.js';

const KEY = 'sk-ant-api03-supersecretvalue0123456789abcdef0123456789abcdef';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'ai-providers-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('AI provider store', () => {
  it('saves encrypted and reads back only a masked prefix', () => {
    const cipher = fakeCipher();
    const store = createAiProviderStore(dir, cipher);
    const view = store.save({ provider: 'anthropic', key: KEY });
    expect(cipher.calls).toBe(1);
    expect(view.keyPrefix).toBe(KEY.slice(0, 12));
    expect(view.configured).toBe(true);
    expect(readFileSync(store.keysPath, 'utf8')).not.toContain(KEY);
    expect(readFileSync(store.indexPath, 'utf8')).not.toContain(KEY);
    expect(JSON.stringify(store.state())).not.toContain(KEY);
    expect(store.revealKey('anthropic')).toBe(KEY);
  });

  it('keeps the prefix to a quarter of a short key', () => {
    expect(maskedKeyPrefix('abcdefghijkl')).toBe('abc');
    expect(maskedKeyPrefix(KEY)).toHaveLength(12);
  });

  it('writes both files owner-only', () => {
    const store = createAiProviderStore(dir, fakeCipher());
    store.save({ provider: 'openai', key: 'sk-proj-abcdefghijklmnop' });
    if (process.platform !== 'win32') {
      expect(statSync(store.keysPath).mode & 0o777).toBe(0o600);
      expect(statSync(store.indexPath).mode & 0o777).toBe(0o600);
    }
  });

  it('survives a restart with the masked key still listed', () => {
    createAiProviderStore(dir, fakeCipher()).save({
      provider: 'gemini',
      key: 'AIzaSyExampleKey123456',
    });
    const again = createAiProviderStore(dir, fakeCipher());
    const gemini = again.state().providers.find((p) => p.id === 'gemini');
    expect(gemini?.keyPrefix).toBe('AIzaS');
    expect(again.revealKey('gemini')).toBe('AIzaSyExampleKey123456');
  });

  it('deletes the key and its ciphertext and clears defaults that used it', () => {
    const store = createAiProviderStore(dir, fakeCipher());
    store.save({ provider: 'anthropic', key: KEY });
    expect(store.defaults()).toEqual({ completion: 'anthropic', edit: 'anthropic' });
    expect(store.remove('anthropic')).toBe(true);
    expect(store.get('anthropic').configured).toBe(false);
    expect(store.revealKey('anthropic')).toBeNull();
    expect(readFileSync(store.keysPath, 'utf8')).not.toContain('anthropic');
    expect(store.defaults()).toEqual({ completion: null, edit: null });
    expect(store.remove('anthropic')).toBe(false);
  });

  it('refuses to save without secure storage and writes nothing', () => {
    const store = createAiProviderStore(dir, fakeCipher({ available: false }));
    expect(store.available()).toBe(false);
    expect(store.state().unavailableReason).toMatch(/secure credential storage/);
    expect(() => store.save({ provider: 'openai', key: 'sk-abcdefghijkl' })).toThrow(
      KeystoreUnavailableError,
    );
    expect(() => readFileSync(store.keysPath)).toThrow();
  });

  it('treats the Linux basic_text backend as unavailable', () => {
    const storage = { ...fakeCipher(), getSelectedStorageBackend: () => 'basic_text' };
    const store = createAiProviderStore(dir, safeStorageCipher(storage, 'linux'));
    expect(store.available()).toBe(false);
    const mac = createAiProviderStore(dir, safeStorageCipher(storage, 'darwin'));
    expect(mac.available()).toBe(true);
  });

  it('validates the custom endpoint and allows it without a key', () => {
    const store = createAiProviderStore(dir, fakeCipher());
    expect(() =>
      store.save({ provider: 'custom', baseUrl: 'http://models.example.com/v1' }),
    ).toThrow(/https/);
    expect(() =>
      store.save({ provider: 'custom', baseUrl: 'https://user:pw@models.example.com/v1' }),
    ).toThrow(/user name and password/);
    const local = store.save({
      provider: 'custom',
      baseUrl: 'http://127.0.0.1:11434/v1/',
      displayName: 'Ollama',
    });
    expect(local.baseUrl).toBe('http://127.0.0.1:11434/v1');
    expect(local.keyPrefix).toBeNull();
    expect(store.revealKey('custom')).toBeNull();
  });

  it('keeps a default the user set to None across later saves', () => {
    const store = createAiProviderStore(dir, fakeCipher());
    store.save({ provider: 'openai', key: 'sk-proj-abcdefghijklmnop' });
    store.setDefaults({ completion: null });
    store.save({ provider: 'gemini', key: 'AIzaSyExampleKey123456' });
    store.save({ provider: 'openai', key: 'sk-proj-replacementkey0000' });
    expect(store.defaults()).toEqual({ completion: null, edit: 'openai' });
  });

  it('keeps a custom key for the same origin and drops it for a new one', () => {
    const store = createAiProviderStore(dir, fakeCipher());
    store.save({ provider: 'custom', baseUrl: 'https://a.example.com/v1', key: KEY });
    store.save({ provider: 'custom', baseUrl: 'https://a.example.com/v2' });
    expect(store.revealKey('custom')).toBe(KEY);
    store.save({ provider: 'custom', baseUrl: 'https://b.example.com/v1' });
    expect(store.get('custom').keyPrefix).toBeNull();
    expect(store.revealKey('custom')).toBeNull();
    expect(readFileSync(store.keysPath, 'utf8')).not.toContain('custom');
  });

  it('keeps the old endpoint with its own key when an endpoint change fails to commit', () => {
    const KEY_B = 'endpoint-b-secret-0123456789abcdef';
    let failIndex = false;
    const write = (file: string, contents: string) => {
      if (failIndex && file.endsWith('ai-providers.json')) throw new Error('disk full');
      writeAtomic(file, contents);
    };
    const store = createAiProviderStore(dir, fakeCipher(), { write });
    store.save({ provider: 'custom', baseUrl: 'https://a.example.com/v1', key: KEY });
    failIndex = true;
    expect(() =>
      store.save({ provider: 'custom', baseUrl: 'https://b.example.com/v1', key: KEY_B }),
    ).toThrow('disk full');
    const after = createAiProviderStore(dir, fakeCipher());
    expect(after.get('custom').baseUrl).toBe('https://a.example.com/v1');
    expect(after.revealKey('custom')).toBe(KEY);
  });

  it('refuses a ciphertext saved for a different origin than the index names', () => {
    const store = createAiProviderStore(dir, fakeCipher());
    store.save({ provider: 'custom', baseUrl: 'https://a.example.com/v1', key: KEY });
    const index = JSON.parse(readFileSync(store.indexPath, 'utf8'));
    index.providers.custom.baseUrl = 'https://b.example.com/v1';
    writeFileSync(store.indexPath, JSON.stringify(index));
    expect(store.revealKey('custom')).toBeNull();
  });

  it('requires a key for the hosted providers', () => {
    const store = createAiProviderStore(dir, fakeCipher());
    expect(() => store.save({ provider: 'openai' })).toThrow(/API key/);
    expect(() => store.save({ provider: 'openai', key: 'sk-abc def ghij' })).toThrow(/spaces/);
  });

  it('stores per-provider models and the global defaults', () => {
    const store = createAiProviderStore(dir, fakeCipher());
    store.save({ provider: 'anthropic', key: KEY });
    store.save({ provider: 'openai', key: 'sk-proj-abcdefghijklmnop' });
    store.setModels('openai', { completion: 'gpt-x-mini', edit: 'gpt-x' });
    expect(store.setDefaults({ edit: 'openai' })).toEqual({
      completion: 'anthropic',
      edit: 'openai',
    });
    const again = createAiProviderStore(dir, fakeCipher());
    expect(again.get('openai').models).toEqual({ completion: 'gpt-x-mini', edit: 'gpt-x' });
    expect(again.defaults()).toEqual({ completion: 'anthropic', edit: 'openai' });
    expect(() => again.setDefaults({ completion: 'gemini' })).toThrow(/Save that provider/);
    expect(() => again.setModels('openai', { completion: 'bad model' })).toThrow();
  });
});

describe('AI provider changes and readiness', () => {
  it('tells listeners after each saved change, and readiness follows the key', async () => {
    const { createAiProviderGateway } = await import('./ai-provider-auth.js');
    const cipher = fakeCipher();
    const decrypt = vi.spyOn(cipher, 'decryptString');
    const store = createAiProviderStore(dir, cipher);
    const gateway = createAiProviderGateway({ store });
    const changed = vi.fn();
    const off = store.onChange(changed);
    expect(gateway.readiness()).toEqual({ completion: false, edit: false });

    store.save({ provider: 'openai', key: 'sk-proj-abcdefghijklmnop' });
    expect(changed).toHaveBeenCalledTimes(1);
    // A key with no model chosen is not ready yet.
    expect(gateway.readiness()).toEqual({ completion: false, edit: false });
    store.setModels('openai', { completion: 'gpt-x-mini' });
    expect(changed).toHaveBeenCalledTimes(2);
    expect(gateway.readiness()).toEqual({ completion: true, edit: false });
    // Readiness never decrypts a key.
    expect(decrypt).not.toHaveBeenCalled();

    store.remove('openai');
    expect(changed).toHaveBeenCalledTimes(3);
    expect(gateway.readiness()).toEqual({ completion: false, edit: false });

    off();
    store.save({ provider: 'gemini', key: 'AIzaSyExampleKey123456' });
    expect(changed).toHaveBeenCalledTimes(3);
  });

  it('keeps saving when a listener throws', () => {
    const store = createAiProviderStore(dir, fakeCipher());
    store.onChange(() => {
      throw new Error('boom');
    });
    expect(() => store.save({ provider: 'openai', key: 'sk-proj-abcdefghijklmnop' })).not.toThrow();
  });
});
