import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createMaskingStore,
  isCaptureSite,
  maskingMenuItems,
  unmaskConfirmation,
  unmaskWithConfirmation,
} from './debug-browser-masking.js';

const dirs: string[] = [];
function tempFile() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'masking-'));
  dirs.push(dir);
  return path.join(dir, 'nested', 'code-mode-browser-masking.json');
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const LOCAL = 'http://localhost:3000';

describe('the saved masking setting', () => {
  it('masks every site by default, loopback included', () => {
    const store = createMaskingStore(tempFile());
    for (const site of [
      LOCAL,
      'http://127.0.0.1:8080',
      'http://[::1]:5173',
      'https://example.com',
    ]) {
      expect(store.isMasked(site)).toBe(true);
    }
    expect(store.unmaskedSites()).toEqual([]);
  });

  it('is per site: another port, scheme or subdomain stays masked', async () => {
    const store = createMaskingStore(null);
    await store.unmask(LOCAL);
    expect(store.isMasked(LOCAL)).toBe(false);
    expect(store.isMasked('http://localhost:5173')).toBe(true);
    expect(store.isMasked('https://localhost:3000')).toBe(true);
    expect(store.isMasked('http://app.localhost:3000')).toBe(true);
  });

  it('survives a restart: a new store reads what the last one saved', async () => {
    const file = tempFile();
    const first = createMaskingStore(file);
    await first.unmask(LOCAL);
    await first.unmask('https://app.example.com');
    await first.mask('https://app.example.com');
    const after = createMaskingStore(file);
    expect(after.isMasked(LOCAL)).toBe(false);
    expect(after.isMasked('https://app.example.com')).toBe(true);
    expect(after.unmaskedSites()).toEqual([LOCAL]);
    expect(after.needsConfirmation(LOCAL)).toBe(false);
    expect(after.needsConfirmation('https://app.example.com')).toBe(false);
  });

  it('tells every listener (each Code mode window) right away', async () => {
    const store = createMaskingStore(tempFile());
    const a = vi.fn();
    const b = vi.fn();
    const stopA = store.onChange(a);
    store.onChange(b);
    const saving = store.unmask(LOCAL);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
    await saving;
    stopA();
    await store.mask(LOCAL);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(2);
  });

  it('resets every site and forgets the confirmations', async () => {
    const file = tempFile();
    const store = createMaskingStore(file);
    await store.unmask(LOCAL);
    await store.unmask('https://example.com');
    await store.resetAll();
    expect(store.unmaskedSites()).toEqual([]);
    expect(store.needsConfirmation(LOCAL)).toBe(true);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ unmasked: [], confirmed: [] });
  });

  it('ignores anything that is not a site, in calls and in the file', async () => {
    const file = tempFile();
    const store = createMaskingStore(file);
    await store.unmask('localhost');
    await store.unmask('');
    await store.unmask('http://localhost:3000/path');
    expect(store.unmaskedSites()).toEqual([]);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(
      file,
      JSON.stringify({ unmasked: ['*', 'localhost', LOCAL, 42], confirmed: 'x' }),
    );
    expect(createMaskingStore(file).unmaskedSites()).toEqual([LOCAL]);
    writeFileSync(file, '{not json');
    expect(createMaskingStore(file).unmaskedSites()).toEqual([]);
  });

  it('knows a site key when it sees one', () => {
    expect(isCaptureSite(LOCAL)).toBe(true);
    expect(isCaptureSite('https://example.com')).toBe(true);
    expect(isCaptureSite('https://example.com/')).toBe(false);
    expect(isCaptureSite('https://example.com:443')).toBe(false);
    expect(isCaptureSite('ws://localhost:3000')).toBe(false);
  });
});

describe('turning masking off', () => {
  it('asks once per site', async () => {
    const store = createMaskingStore(null);
    const confirm = vi.fn(async () => true);
    expect(await unmaskWithConfirmation(store, LOCAL, confirm)).toBe(true);
    await store.mask(LOCAL);
    expect(await unmaskWithConfirmation(store, LOCAL, confirm)).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(await unmaskWithConfirmation(store, 'http://localhost:5173', confirm)).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it('leaves the site masked when the person says no, and asks again next time', async () => {
    const store = createMaskingStore(null);
    const confirm = vi.fn(async () => false);
    expect(await unmaskWithConfirmation(store, LOCAL, confirm)).toBe(false);
    expect(store.isMasked(LOCAL)).toBe(true);
    expect(store.needsConfirmation(LOCAL)).toBe(true);
  });

  it('names the site and what the agent will read, in plain copy', () => {
    const { message, detail } = unmaskConfirmation(LOCAL);
    expect(message).toContain(LOCAL);
    expect(detail).toMatch(/login headers, cookies and tokens/);
    expect(detail).toMatch(/until you turn it back off/);
    expect(`${message}${detail}`).not.toMatch(/[–—]/);
  });
});

describe('the credentials menu', () => {
  it('offers the tab site, lists unmasked sites and Reset all', async () => {
    const store = createMaskingStore(null);
    expect(maskingMenuItems(LOCAL, store)).toContainEqual({
      type: 'action',
      label: 'Show credentials to the agent...',
      action: { op: 'unmask', site: LOCAL },
    });
    expect(
      maskingMenuItems(LOCAL, store).some((i) => i.type === 'action' && i.label === 'Reset all'),
    ).toBe(false);
    await store.unmask('https://example.com');
    await store.unmask(LOCAL);
    const items = maskingMenuItems(LOCAL, store);
    expect(items).toContainEqual({
      type: 'action',
      label: 'Hide credentials from the agent',
      action: { op: 'mask', site: LOCAL },
    });
    expect(items).toContainEqual({
      type: 'action',
      label: 'Hide for https://example.com',
      action: { op: 'mask', site: 'https://example.com' },
    });
    expect(items.at(-1)).toEqual({
      type: 'action',
      label: 'Reset all',
      action: { op: 'resetAll' },
    });
    const labels = items.map((i) => ('label' in i ? i.label : '')).join(' ');
    expect(labels).not.toMatch(/[–—]/);
  });

  it('cannot unmask anything without a page', () => {
    const items = maskingMenuItems(null, createMaskingStore(null));
    expect(items.some((i) => i.type === 'action')).toBe(false);
  });
});
