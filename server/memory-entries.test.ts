import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import {
  applyMemoryDeltas,
  getInjectedMemoryEntryIds,
  maxRetiresAllowed,
  memoryProseBlocks,
  memoryStorePath,
  mutateMemory,
  parseMemoryDeltaResponse,
  readMemoryStore,
  reconcileMemoryEntries,
  renderMemoryEntries,
  selectMemoryEntries,
  type MemoryEntry,
  type MemoryStore,
} from './memory-entries.js';
import { getMemoryContext, updateMemory } from './memory.js';

const NOW = new Date('2026-12-01T12:00:00.000Z');

function importFile(raw: string, store: MemoryStore = { entries: [] }) {
  const { store: next } = reconcileMemoryEntries(raw, store, { now: NOW });
  return { store: next, rendered: renderMemoryEntries(raw, next) };
}

function byText(store: MemoryStore, text: string): MemoryEntry {
  const e = store.entries.find((x) => x.text === text);
  if (!e) throw new Error(`no entry ${text}`);
  return e;
}

const SAMPLE = [
  '# MEMORY.md - demo',
  '',
  'Long-term memory for key decisions.',
  '',
  '## Key Decisions',
  '',
  '- Port is 3051',
  '- Epics run through a manager thread.',
  '  - Upgrade step: paused epics resume on Run phase.',
  '',
  '```md',
  '- not a fact, an example',
  '## not a heading',
  '```',
  '',
  '| a | b |',
  '| - | - |',
  '',
  '## Known Issues',
  '* Flaky e2e shard 3',
  '',
].join('\n');

describe('reconcile and render', () => {
  it('imports every bullet and keeps prose, tables, fences and nested lines in place', () => {
    const { store, rendered } = importFile(SAMPLE);
    expect(store.entries.map((e) => e.text)).toEqual([
      'Port is 3051',
      'Epics run through a manager thread.\n  - Upgrade step: paused epics resume on Run phase.',
      'Flaky e2e shard 3',
    ]);
    expect(store.entries.map((e) => e.subsection)).toEqual([
      'Key Decisions',
      'Key Decisions',
      'Known Issues',
    ]);
    // Only bullet lines change: they gain ids.
    const stripped = rendered.replace(/^([-*]) \[mem-[0-9a-f]{8}\] /gm, '- ');
    expect(stripped).toBe(SAMPLE.replace('* Flaky', '- Flaky'));
    expect(rendered).toContain('- not a fact, an example');
  });

  it('is idempotent: reconciling a render against its own store changes nothing', () => {
    const { store, rendered } = importFile(SAMPLE);
    const again = reconcileMemoryEntries(rendered, store, { now: NOW });
    expect(again.changed).toBe(false);
    expect(renderMemoryEntries(rendered, again.store)).toBe(rendered);
  });

  it('gives the same ids to a preview and a later write (ids derive from text)', () => {
    const a = importFile(SAMPLE).store.entries.map((e) => e.id);
    const b = importFile(SAMPLE).store.entries.map((e) => e.id);
    expect(a).toEqual(b);
  });

  it('round-trips human edits: edited text adopted, added bullet imported, removed bullet retired', () => {
    const { store, rendered } = importFile(SAMPLE);
    const port = byText(store, 'Port is 3051');
    const flaky = byText(store, 'Flaky e2e shard 3');
    const edited = rendered
      .replace(`[${port.id}] Port is 3051`, `[${port.id}] Port is 4000`)
      .replace(/^- \[mem-[0-9a-f]{8}\] Flaky e2e shard 3\n/m, '')
      .replace('## Known Issues\n', '## Known Issues\n- Hand-written note\n');

    const { store: next, changed } = reconcileMemoryEntries(edited, store, { now: NOW });
    expect(changed).toBe(true);
    const portAfter = next.entries.find((e) => e.id === port.id)!;
    expect(portAfter.text).toBe('Port is 4000');
    expect(portAfter.history.at(-1)).toMatchObject({ action: 'edited', text: 'Port is 3051' });
    expect(byText(next, 'Hand-written note')).toMatchObject({
      status: 'active',
      source: 'file',
      subsection: 'Known Issues',
    });
    const flakyAfter = next.entries.find((e) => e.id === flaky.id)!;
    expect(flakyAfter.status).toBe('retired');
    expect(flakyAfter.retiredAt).toBe(NOW.toISOString());
  });

  it('imports a bullet copied with its id as a second fact instead of dropping it', () => {
    const { store, rendered } = importFile('## A\n- Fact one\n');
    const id = store.entries[0]!.id;
    const copied = `${rendered}- [${id}] Fact two\n`;
    const { store: next } = reconcileMemoryEntries(copied, store, { now: NOW });
    expect(next.entries.map((e) => e.text)).toEqual(['Fact one', 'Fact two']);
    const out = renderMemoryEntries(copied, next);
    expect(out).toContain('Fact one');
    expect(out).toContain('Fact two');
  });

  it('lets a managed bullet keep its entry when an untagged copy precedes it', () => {
    const { store } = importFile('## A\n- Port is 3051\n');
    const id = store.entries[0]!.id;
    const saved = `## A\n- Port is 3051\n- [${id}] Port is 4000\n`;
    const { store: next } = reconcileMemoryEntries(saved, store, { now: NOW });
    expect(next.entries.find((e) => e.id === id)!.text).toBe('Port is 4000');
    expect(next.entries.filter((e) => e.status === 'active').map((e) => e.text)).toEqual([
      'Port is 4000',
      'Port is 3051',
    ]);
    const out = renderMemoryEntries(saved, next);
    expect(out).toContain(`- [${id}] Port is 4000`);
    expect(out).toMatch(/- \[mem-[0-9a-f]{8}\] Port is 3051\n/);
  });

  it('keeps a file without a trailing newline that way', () => {
    const { rendered } = importFile('## A\n- Fact');
    expect(rendered.endsWith('Fact')).toBe(true);
  });
});

describe('applyMemoryDeltas', () => {
  function seed(): MemoryStore {
    return importFile(
      '## Facts\n- Port is 3051\n- Uses SQLite\n- Deploys via PM2\n- CI on Finalize\n- Node 22\n',
    ).store;
  }

  it('applies add, update, retire and confirm in order', () => {
    const store = seed();
    const port = byText(store, 'Port is 3051');
    const pm2 = byText(store, 'Deploys via PM2');
    const sqlite = byText(store, 'Uses SQLite');
    const later = new Date('2026-12-02T00:00:00.000Z');
    const r = applyMemoryDeltas(
      store,
      [
        { op: 'add', text: 'Docs live in the wiki', section: 'Facts' },
        { op: 'update', id: port.id, text: 'Port is 4000' },
        { op: 'retire', id: pm2.id, reason: 'Moved to ECS' },
        { op: 'confirm', id: sqlite.id },
      ],
      { now: later, source: 'session', sourceRef: 's1' },
    );
    expect(r.refused).toBeNull();
    expect(r.rejected).toEqual([]);
    expect(r.added).toHaveLength(1);
    expect(port.text).toBe('Port is 4000');
    expect(port.history.at(-1)).toMatchObject({ action: 'updated', text: 'Port is 3051' });
    expect(sqlite.lastConfirmedAt).toBe(later.toISOString());
    expect(byText(store, 'Docs live in the wiki')).toMatchObject({
      source: 'session',
      sourceRef: 's1',
      subsection: 'Facts',
    });
  });

  it('retires a superseded fact with its end date and keeps it in the store', () => {
    const store = seed();
    const pm2 = byText(store, 'Deploys via PM2');
    const raw = renderMemoryEntries(
      '## Facts\n- Port is 3051\n- Uses SQLite\n- Deploys via PM2\n- CI on Finalize\n- Node 22\n',
      store,
    );
    applyMemoryDeltas(
      store,
      [
        { op: 'retire', id: pm2.id, reason: 'Superseded: deploys moved to ECS' },
        { op: 'add', text: 'Deploys run on ECS', section: 'Facts' },
      ],
      { now: NOW, source: 'session' },
    );
    expect(pm2).toMatchObject({
      status: 'retired',
      text: 'Deploys via PM2',
      retiredAt: NOW.toISOString(),
      retireReason: 'Superseded: deploys moved to ECS',
    });
    expect(store.entries).toContain(pm2);
    const out = renderMemoryEntries(raw, store);
    expect(out).not.toContain('Deploys via PM2');
    expect(out).toContain('Deploys run on ECS');
    const sel = selectMemoryEntries(store.entries, 'deploys', { budget: 2000, now: NOW });
    expect(sel.entries.map((e) => e.id)).not.toContain(pm2.id);
  });

  it('rejects deltas naming an unknown or retired id instead of guessing a target', () => {
    const store = seed();
    const pm2 = byText(store, 'Deploys via PM2');
    pm2.status = 'retired';
    const before = JSON.stringify(store.entries.filter((e) => e.id !== pm2.id));
    const r = applyMemoryDeltas(
      store,
      [
        { op: 'update', id: 'mem-00000000', text: 'Port is 3052' },
        { op: 'update', id: pm2.id, text: 'Deploys via PM2 and ECS' },
      ],
      { now: NOW, source: 'session' },
    );
    expect(r.rejected.map((x) => x.reason)).toEqual([
      'unknown entry id mem-00000000',
      `entry ${pm2.id} is retired`,
    ]);
    expect(JSON.stringify(store.entries.filter((e) => e.id !== pm2.id))).toBe(before);
  });

  it('rejects deltas whose target text changed since the model saw it', () => {
    const store = seed();
    const port = byText(store, 'Port is 3051');
    const node = byText(store, 'Node 22');
    const seenText = new Map(store.entries.map((e) => [e.id, e.text]));
    port.text = 'Port is 5000';
    const r = applyMemoryDeltas(
      store,
      [
        { op: 'update', id: port.id, text: 'Port is 4000' },
        { op: 'retire', id: port.id, reason: 'old' },
        { op: 'confirm', id: node.id },
      ],
      { now: NOW, source: 'session', seenText },
    );
    expect(r.rejected.map((x) => x.reason)).toEqual([
      `entry ${port.id} changed since the model saw it`,
      `entry ${port.id} changed since the model saw it`,
    ]);
    expect(port).toMatchObject({ text: 'Port is 5000', status: 'active' });
    expect(r.confirmed).toEqual([node.id]);
  });

  it('treats an add with identical text (ignoring whitespace) as a confirm', () => {
    const store = seed();
    const r = applyMemoryDeltas(store, [{ op: 'add', text: '  Port   is 3051 ' }], {
      now: NOW,
      source: 'wiki',
    });
    expect(r.added).toEqual([]);
    expect(r.confirmed).toEqual([byText(store, 'Port is 3051').id]);
    expect(store.entries).toHaveLength(5);
  });

  it('does not merge texts that differ in anything but whitespace', () => {
    const store = seed();
    applyMemoryDeltas(store, [{ op: 'add', text: 'port is 3051' }], { now: NOW, source: 'wiki' });
    expect(store.entries).toHaveLength(6);
  });

  it('refuses a batch that retires more than the allowed share, so a rewrite cannot shrink the store', () => {
    const store = seed();
    const snapshot = JSON.stringify(store);
    const rewrite = [
      ...store.entries.map((e) => ({ op: 'retire' as const, id: e.id, reason: 'rewritten' })),
      { op: 'add' as const, text: 'Everything in one line' },
    ];
    const r = applyMemoryDeltas(store, rewrite, {
      now: NOW,
      source: 'session',
      maxRetireShare: 0.2,
    });
    expect(r.refused).toMatch(/retires 5 of 5/);
    expect(JSON.stringify(store)).toBe(snapshot);
  });

  it('allows at least one retire and otherwise the configured share', () => {
    expect(maxRetiresAllowed(0, 0.2)).toBe(0);
    expect(maxRetiresAllowed(3, 0.2)).toBe(1);
    expect(maxRetiresAllowed(50, 0.2)).toBe(10);
    expect(maxRetiresAllowed(50, Number.NaN)).toBe(10);
  });
});

describe('parseMemoryDeltaResponse', () => {
  it('accepts a fenced JSON object', () => {
    const r = parseMemoryDeltaResponse(
      '```json\n{"deltas":[{"op":"confirm","id":"mem-1a2b3c4d"}]}\n```',
    );
    expect(r).toEqual({ ok: true, deltas: [{ op: 'confirm', id: 'mem-1a2b3c4d' }] });
  });

  it('treats NO_CHANGES_NEEDED as an empty batch', () => {
    expect(parseMemoryDeltaResponse('NO_CHANGES_NEEDED')).toEqual({ ok: true, deltas: [] });
  });

  it.each([
    ['# MEMORY.md\n\n- a full rewrite'],
    ['{"deltas":[{"op":"replace_all","text":"x"}]}'],
    ['{"deltas":[{"op":"update","id":"lesson-1a2b3c4d","text":"x"}]}'],
    ['{"deltas":[{"op":"retire","id":"mem-1a2b3c4d"}]}'],
    ['{"deltas": [ not json'],
  ])('rejects malformed output %#', (reply) => {
    expect(parseMemoryDeltaResponse(reply).ok).toBe(false);
  });
});

describe('selectMemoryEntries', () => {
  function entries(): MemoryEntry[] {
    const lines = Array.from(
      { length: 60 },
      (_, i) => `- Filler fact number ${i} about unrelated topic ${i}`,
    );
    lines.splice(3, 0, '- The Slack bot token rotates monthly');
    return importFile(`## Facts\n${lines.join('\n')}\n`).store.entries;
  }

  it('picks an early entry relevant to the turn that a tail cut would drop', () => {
    const sel = selectMemoryEntries(entries(), 'why is the slack bot failing?', {
      budget: 300,
      now: NOW,
    });
    expect(sel.text).toContain('Slack bot token rotates monthly');
    expect(sel.text.length).toBeLessThanOrEqual(300);
    expect(sel.totalActive).toBe(61);
  });

  it('still injects a maximum-length model entry and a longer hand-written bullet', () => {
    const store = importFile('## Facts\n- Short unrelated fact\n').store;
    applyMemoryDeltas(
      store,
      [{ op: 'add', text: `Redis cache ${'x'.repeat(1985)}`, section: 'Facts' }],
      { now: NOW, source: 'session' },
    );
    const added = store.entries.at(-1)!;
    expect(added.text.length).toBe(1997);
    const viaModel = selectMemoryEntries(store.entries, 'redis cache', { budget: 2000, now: NOW });
    expect(viaModel.entries.map((e) => e.id)).toContain(added.id);
    expect(viaModel.text).toContain('...(truncated; full text in MEMORY.md)');
    expect(viaModel.text.length).toBeLessThanOrEqual(2000);

    const hand = importFile(`## Facts\n- Kafka topics ${'y '.repeat(3000)}\n- Other fact\n`).store;
    const viaHand = selectMemoryEntries(hand.entries, 'kafka topics', { budget: 2000, now: NOW });
    expect(viaHand.text).toContain('- Kafka topics');
    expect(viaHand.text).toContain('Other fact');
    expect(viaHand.text.length).toBeLessThanOrEqual(2000);
  });

  it('prefers recently confirmed entries when nothing matches', () => {
    const list = entries();
    list[10]!.lastConfirmedAt = '2020-01-01T00:00:00.000Z';
    const sel = selectMemoryEntries(list, '', { budget: 2000, now: NOW });
    expect(sel.entries.map((e) => e.id)).not.toContain(list[10]!.id);
  });
});

describe('workspace integration', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'memory-entries-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('updateMemory imports a Memory page save and writes ids back', () => {
    updateMemory(dir, '# Memory\n\n## Facts\n- Port is 3051\n');
    const file = readFileSync(path.join(dir, 'MEMORY.md'), 'utf-8');
    expect(file).toMatch(/^# Memory\n\n## Facts\n- \[mem-[0-9a-f]{8}\] Port is 3051\n$/);
    // A later save without the ids (an editor that kept the old text) is the same entry.
    updateMemory(dir, '# Memory\n\n## Facts\n- Port is 3051\n- New hand fact\n');
    const store = readMemoryStore(memoryStorePath(dir));
    expect(store.entries.map((e) => [e.text, e.status])).toEqual([
      ['Port is 3051', 'active'],
      ['New hand fact', 'active'],
    ]);
  });

  it('keeps the previous store when a store write fails part way', () => {
    updateMemory(dir, '## Facts\n- Port is 3051\n');
    const storePath = memoryStorePath(dir);
    const before = readFileSync(storePath, 'utf-8');
    // Block the temp file so the write fails before anything replaces the store.
    mkdirSync(`${storePath}.tmp-${process.pid}`);
    expect(() =>
      mutateMemory(dir, (store) => {
        store.entries[0]!.text = 'Port is 4000';
      }),
    ).toThrow();
    expect(readFileSync(storePath, 'utf-8')).toBe(before);
    expect(readMemoryStore(storePath).entries.map((e) => e.text)).toEqual(['Port is 3051']);
    rmSync(`${storePath}.tmp-${process.pid}`, { recursive: true });
    // The next write goes through and nothing was lost.
    updateMemory(dir, '## Facts\n- Port is 3051\n- Second fact\n');
    expect(readMemoryStore(storePath).entries.map((e) => e.text)).toEqual([
      'Port is 3051',
      'Second fact',
    ]);
  });

  it('getMemoryContext injects relevant entries and records their ids for the session', () => {
    const lines = Array.from({ length: 80 }, (_, i) => `- Filler fact ${i} about topic ${i}`);
    lines.splice(1, 0, '- Kanban columns are per-project UUIDs');
    writeFileSync(path.join(dir, 'MEMORY.md'), `# Memory\n\n## Facts\n${lines.join('\n')}\n`);

    const ctx = getMemoryContext(dir, { query: 'move the kanban card', sessionId: 'sess-9' });
    expect(ctx).toContain('Kanban columns are per-project UUIDs');
    expect(ctx).not.toContain('...(truncated)');
    const ids = getInjectedMemoryEntryIds(dir, 'sess-9');
    expect(ids.length).toBeGreaterThan(0);
    // Read-only: injection never rewrites the file.
    expect(readFileSync(path.join(dir, 'MEMORY.md'), 'utf-8')).not.toContain('[mem-');
    // The recorded ids are the ones the file gets on its first write.
    mutateMemory(dir, () => undefined);
    const store = readMemoryStore(memoryStorePath(dir));
    const kanban = byText(store, 'Kanban columns are per-project UUIDs');
    expect(ids).toContain(kanban.id);
  });

  const MIXED = [
    '# Memory',
    '',
    'Production deploys require approval from an Owner.',
    '',
    '## Ports',
    '',
    '| service | port |',
    '| ------- | ---- |',
    '| api     | 3051 |',
    '',
    '- Client dev server runs on 3050',
    '',
  ].join('\n');

  it('injects prose and tables from a mixed file that fits the budget', () => {
    writeFileSync(path.join(dir, 'MEMORY.md'), MIXED);
    mutateMemory(dir, () => undefined);
    const ctx = getMemoryContext(dir, { query: 'unrelated question', sessionId: 's-mixed' });
    expect(ctx).toContain('Production deploys require approval from an Owner.');
    expect(ctx).toContain('| api     | 3051 |');
    expect(ctx).toContain('- Client dev server runs on 3050');
    expect(ctx).not.toContain('[mem-');
    expect(getInjectedMemoryEntryIds(dir, 's-mixed')).toHaveLength(1);
  });

  it('ranks prose blocks with entries when the file is over budget', () => {
    const filler = Array.from({ length: 80 }, (_, i) => `- Filler fact ${i} about topic ${i}`);
    writeFileSync(path.join(dir, 'MEMORY.md'), `${MIXED}${filler.join('\n')}\n`);
    const ctx = getMemoryContext(dir, { query: 'can I ship production deploys without approval?' });
    expect(ctx).toContain('Production deploys require approval from an Owner.');
    expect(ctx.length).toBeLessThan(2300);
    const ports = getMemoryContext(dir, { query: 'which port does the api use' });
    expect(ports).toContain('| api     | 3051 |');
  });

  it('splits prose at blank lines and headings but keeps a fenced block whole', () => {
    const raw = '# T\n\nPara one\nstill one\n\n```\na\n\nb\n```\n## S\n- bullet\nAfter bullet\n';
    expect(memoryProseBlocks(raw)).toEqual([
      { text: 'Para one\nstill one', subsection: 'T' },
      { text: '```\na\n\nb\n```', subsection: 'T' },
      { text: 'After bullet', subsection: 'S' },
    ]);
  });

  it('falls back to the file tail when MEMORY.md has no bullets', () => {
    writeFileSync(path.join(dir, 'MEMORY.md'), `# Memory\n\n${'prose '.repeat(600)}END`);
    const ctx = getMemoryContext(dir, { query: 'anything' });
    expect(ctx).toContain('...(truncated)');
    expect(ctx).toContain('END');
  });
});
