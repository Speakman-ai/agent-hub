import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';
import type { EditorImportResult } from './editor-import.js';

const html = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), 'editor-import.html'),
  'utf8',
);

const emptyPlan = {
  sourceId: 'cursor',
  sourceName: 'Cursor',
  settings: {
    add: [{ key: 'a.b', value: 1 }],
    conflicts: [],
    dropped: [],
    unchanged: 0,
    error: null,
  },
  keybindings: { add: [], conflicts: [], source: [], dropped: [], unchanged: 0, error: null },
  snippets: { add: [], conflicts: [], unchanged: 0, failed: [] } as Record<string, unknown>,
  extensionPlan: { install: [], alreadyInstalled: [], skipped: [] },
};

async function settle() {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
}

describe('import page', () => {
  it('shows the backup file names on the result page', async () => {
    const result: EditorImportResult = {
      sourceName: 'Cursor',
      settings: 1,
      keybindings: 0,
      snippets: 0,
      backups: ['/p/User/settings.before-import.json', '/p/User/keybindings.before-import.json'],
      installed: [],
      failed: [],
      skipped: [{ id: 'ms-python.vscode-pylance', reason: 'not on Open VSX' }],
      reloadNeeded: false,
    };
    const api = {
      start: vi.fn(async () => ({
        reason: 'menu',
        sources: [
          {
            id: 'cursor',
            name: 'Cursor',
            userDir: '/u',
            hasSettings: true,
            hasKeybindings: false,
            snippets: 0,
            extensionCount: 0,
          },
        ],
      })),
      preview: vi.fn(async () => ({ token: 't', plan: emptyPlan })),
      apply: vi.fn(async () => result),
      onProgress: vi.fn(),
      close: vi.fn(),
    };
    const dom = new JSDOM(html, {
      runScripts: 'dangerously',
      beforeParse(window) {
        Object.assign(window, { editorImport: api });
      },
    });
    const doc = dom.window.document;
    const click = (label: string) =>
      [...doc.querySelectorAll('button')].find((b) => b.textContent === label)?.click();

    await settle();
    click('Review changes');
    await settle();
    expect(api.apply).not.toHaveBeenCalled();
    click('Apply');
    await settle();

    const text = doc.getElementById('main')?.textContent ?? '';
    expect(text).toContain('/p/User/settings.before-import.json');
    expect(text).toContain('/p/User/keybindings.before-import.json');
    expect(text).toContain('ms-python.vscode-pylance');
    expect(text).not.toContain('[object');
    dom.window.close();
  });
});

describe('import preview', () => {
  it('shows keybinding args on both sides of a conflict, and long values in full', async () => {
    const longValue = { list: Array.from({ length: 30 }, (_, i) => `entry-${i}`) };
    const plan = {
      ...emptyPlan,
      settings: { ...emptyPlan.settings, add: [{ key: 'long.setting', value: longValue }] },
      snippets: {
        add: [],
        conflicts: [
          {
            name: 'ts.json',
            current: '{ "log": { "body": "console.log()" }, "mine": { "body": "x" } }',
            incoming: '{ "log": { "body": "print()" }, "new": { "body": "y" } }',
            snippets: { added: ['new'], changed: ['log'], removed: ['mine'] },
          },
        ],
        unchanged: 0,
        failed: [{ name: 'locked.json', error: 'EACCES: permission denied' }],
      },
      keybindings: {
        ...emptyPlan.keybindings,
        conflicts: [
          {
            incoming: { key: 'ctrl+1', command: 'type', args: { text: 'B' } },
            current: [{ key: 'ctrl+1', command: 'type', args: { text: 'A' } }],
            present: false,
          },
        ],
      },
    };
    const api = {
      start: vi.fn(async () => ({
        reason: 'menu',
        sources: [
          {
            id: 'cursor',
            name: 'Cursor',
            userDir: '/u',
            hasSettings: true,
            hasKeybindings: true,
            snippets: 0,
            extensionCount: 0,
          },
        ],
      })),
      preview: vi.fn(async () => ({ token: 't', plan })),
      apply: vi.fn(),
      onProgress: vi.fn(),
      close: vi.fn(),
    };
    const dom = new JSDOM(html, {
      runScripts: 'dangerously',
      beforeParse(window) {
        Object.assign(window, { editorImport: api });
      },
    });
    const doc = dom.window.document;
    await settle();
    [...doc.querySelectorAll('button')].find((b) => b.textContent === 'Review changes')?.click();
    await settle();

    const items = [...doc.querySelectorAll('li')].map((li) => li.textContent ?? '');
    const conflict = items.find((t) => t.includes('ctrl+1'));
    expect(conflict).toContain('{"text":"B"}');
    expect(conflict).toContain('{"text":"A"}');
    const long = [...doc.querySelectorAll('details.value pre')].map((p) => p.textContent ?? '');
    expect(long.some((t) => t.includes('entry-29'))).toBe(true);
    const snippet = doc.querySelector('li.snippet-file')?.textContent ?? '';
    expect(snippet).toContain('Snippets removed if replaced: mine');
    expect(snippet).toContain('Changed snippets: log');
    expect(snippet).toContain('console.log()');
    expect(snippet).toContain('print()');
    const unreadable = items.find((t) => t.includes('locked.json'));
    expect(unreadable).toContain('EACCES: permission denied');
    expect(api.apply).not.toHaveBeenCalled();
    dom.window.close();
  });
});
