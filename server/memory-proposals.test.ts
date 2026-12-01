import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ refuse: null as string | null }));

// The real applier, except a test can make it refuse the batch.
vi.mock('./memory-entries.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./memory-entries.js')>();
  return {
    ...actual,
    applyMemoryDeltas: (...args: Parameters<typeof actual.applyMemoryDeltas>) =>
      mocks.refuse
        ? {
            refused: mocks.refuse,
            added: [],
            updated: [],
            retired: [],
            confirmed: [],
            rejected: [],
          }
        : actual.applyMemoryDeltas(...args),
  };
});

import { MEMORY_FILE, mutateMemory, readMemoryStore, memoryStorePath } from './memory-entries.js';
import {
  listMemoryProposals,
  readMemoryProposals,
  recordMemoryProposal,
  reviewMemoryProposal,
} from './memory-proposals.js';

describe('pending memory proposals', () => {
  let ws: string;
  let ids: string[];
  const memory = () => readFileSync(path.join(ws, MEMORY_FILE), 'utf-8');

  beforeEach(() => {
    mocks.refuse = null;
    ws = mkdtempSync(path.join(os.tmpdir(), 'memory-proposals-'));
    writeFileSync(
      path.join(ws, MEMORY_FILE),
      '# Memory\n\n## Notes\n- The API runs on port 3051.\n- Deploys go through Finalize.\n',
    );
    ids = mutateMemory(ws, (store) => store.entries.map((e) => e.id));
  });

  afterEach(() => rmSync(ws, { recursive: true, force: true }));

  const record = (delta: unknown, shownIds: string[] = ids) =>
    recordMemoryProposal({ workspace: ws, delta, sessionId: 's1', shownIds, evidence: null });

  it('records an add as pending without touching MEMORY.md', () => {
    const before = memory();
    const res = record({ op: 'add', text: 'Server tests mock the CLI wrapper.' });
    expect(res.ok).toBe(true);
    expect(memory()).toBe(before);
    expect(listMemoryProposals(ws)).toMatchObject([{ status: 'pending', stale: false }]);
  });

  it('refuses a target the session was not shown, an unknown id, and a no-op', () => {
    expect(record({ op: 'retire', id: ids[0], reason: 'wrong' }, [ids[1]!])).toMatchObject({
      ok: false,
      code: 'target_not_shown',
    });
    expect(record({ op: 'retire', id: 'mem-00000000', reason: 'wrong' })).toMatchObject({
      ok: false,
      code: 'target_unknown',
    });
    // Identical text (whitespace aside) is the same entry.
    expect(record({ op: 'add', text: 'The API  runs on port 3051.' })).toMatchObject({
      ok: false,
      code: 'no_change',
    });
    expect(record({ op: 'confirm', id: ids[0] })).toMatchObject({ ok: false, code: 'malformed' });
  });

  it('refuses the same change twice while it is pending', () => {
    expect(record({ op: 'add', text: 'Server tests mock the CLI wrapper.' }).ok).toBe(true);
    expect(record({ op: 'add', text: 'Server tests  mock the CLI wrapper.' })).toMatchObject({
      ok: false,
      code: 'duplicate',
    });
  });

  it('only a person can approve, and approval applies through the applier', () => {
    const res = record({ op: 'add', text: 'Server tests mock the CLI wrapper.' });
    if (!res.ok) throw new Error(res.error);
    const byKey = reviewMemoryProposal({
      workspace: ws,
      proposalId: res.record.id,
      action: 'approve',
      reviewerIsPerson: false,
    });
    expect(byKey).toMatchObject({ ok: false, code: 'requires_person' });
    expect(memory()).not.toContain('mock the CLI wrapper');

    const byPerson = reviewMemoryProposal({
      workspace: ws,
      proposalId: res.record.id,
      action: 'approve',
      reviewerIsPerson: true,
    });
    expect(byPerson).toMatchObject({ ok: true, record: { status: 'approved' } });
    expect(memory()).toContain('Server tests mock the CLI wrapper.');
    const added = readMemoryStore(memoryStorePath(ws)).entries.find((e) =>
      e.text.includes('mock the CLI'),
    );
    expect(added).toMatchObject({ source: 'reflector', sourceRef: 's1' });
    expect(readMemoryProposals(ws)[0]).toMatchObject({ status: 'approved', entryId: added!.id });
  });

  it('a changed target is not applied until the reviewer confirms its current text', () => {
    const res = record({ op: 'update', id: ids[0], text: 'The API runs on port 4000.' });
    if (!res.ok) throw new Error(res.error);
    writeFileSync(
      path.join(ws, MEMORY_FILE),
      memory().replace('port 3051.', 'port 3051 behind nginx.'),
    );
    expect(listMemoryProposals(ws)[0]).toMatchObject({
      stale: true,
      target: { text: 'The API runs on port 3051 behind nginx.' },
    });

    const first = reviewMemoryProposal({
      workspace: ws,
      proposalId: res.record.id,
      action: 'approve',
      reviewerIsPerson: true,
    });
    expect(first).toMatchObject({
      ok: false,
      code: 'stale',
      currentText: 'The API runs on port 3051 behind nginx.',
    });
    expect(memory()).not.toContain('port 4000');

    const confirmed = reviewMemoryProposal({
      workspace: ws,
      proposalId: res.record.id,
      action: 'approve',
      reviewerIsPerson: true,
      confirmedTargetText: 'The API runs on port 3051 behind nginx.',
    });
    expect(confirmed).toMatchObject({
      ok: true,
      record: { approvedAgainstText: 'The API runs on port 3051 behind nginx.' },
    });
    expect(memory()).toContain('The API runs on port 4000.');
  });

  it('a retired target cannot be approved; the proposal stays pending', () => {
    const res = record({ op: 'update', id: ids[1], text: 'Deploys go through Finalize only.' });
    if (!res.ok) throw new Error(res.error);
    writeFileSync(path.join(ws, MEMORY_FILE), memory().replace(/^.*Deploys go.*\n/m, ''));
    const out = reviewMemoryProposal({
      workspace: ws,
      proposalId: res.record.id,
      action: 'approve',
      reviewerIsPerson: true,
    });
    expect(out).toMatchObject({ ok: false, code: 'target_gone' });
    expect(readMemoryProposals(ws)[0]!.status).toBe('pending');
  });

  it('an applier refusal is returned and leaves the proposal pending', () => {
    const res = record({ op: 'retire', id: ids[0], reason: 'Port moved.' });
    if (!res.ok) throw new Error(res.error);
    mocks.refuse = 'batch retires 1 of 2 active entries; at most 0 allowed';
    const out = reviewMemoryProposal({
      workspace: ws,
      proposalId: res.record.id,
      action: 'approve',
      reviewerIsPerson: true,
    });
    expect(out).toMatchObject({ ok: false, code: 'refused', error: mocks.refuse });
    expect(readMemoryProposals(ws)[0]!.status).toBe('pending');
    expect(memory()).toContain('port 3051');
  });

  it('reject needs no person and leaves MEMORY.md alone; reconcile keeps pending items', () => {
    const a = record({ op: 'add', text: 'Server tests mock the CLI wrapper.' });
    const b = record({ op: 'add', text: 'Client copy never uses em dashes.' });
    if (!a.ok || !b.ok) throw new Error('record failed');
    const before = memory();
    expect(
      reviewMemoryProposal({
        workspace: ws,
        proposalId: a.record.id,
        action: 'reject',
        reviewerIsPerson: false,
        reason: 'not a fact',
      }),
    ).toMatchObject({ ok: true, record: { status: 'rejected', rejectReason: 'not a fact' } });
    expect(memory()).toBe(before);
    // A reconcile (a hand edit imported) does not consume the queue.
    mutateMemory(ws, () => undefined, { fileContent: `${before}- A hand-added fact.\n` });
    expect(listMemoryProposals(ws).map((p) => p.id)).toEqual([b.record.id]);
  });
});
