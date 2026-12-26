import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import { describe, it, expect, beforeAll } from 'vitest';
import type supertest from 'supertest';
import { getRequest, createProject, createCard } from './helpers.js';

// ═══════════════════════════════════════════════════════════════════
// Scoping invariant: a card linked to an epic ALWAYS lands in a phase.
//
// An epic-linked card with `phase_id = null` is invisible in the phase
// flowchart (grouped by phase_id) and the autonomous phase runner
// (dispatches by phase_id) never picks it up. So whenever a card gets an
// epic without an explicit phase, the API auto-resolves the epic's phase —
// using the epic's current phase (never one the epic already moved past), or
// materializing a default "Phase 1" when the epic has none.
//   - POST /board/cards            — epicId without phaseId
//   - PUT  /board/cards/:id         — epicId set without phaseId; epic swap
//   - POST /board/cards/:id/epic    — link resolves a phase, unlink clears it
// ═══════════════════════════════════════════════════════════════════

let request: supertest.Agent;
let projectId: string;

async function createEpic(name: string): Promise<string> {
  const res = await request
    .post(`/api/projects/${projectId}/board/epics`)
    .send({ name })
    .expect(200);
  return (res.body as { id: string }).id;
}

async function createPhase(epicId: string, name: string): Promise<string> {
  const res = await request
    .post(`/api/projects/${projectId}/board/phases`)
    .send({ epicId, name })
    .expect(200);
  return (res.body as { id: string }).id;
}

async function phasesForEpic(epicId: string): Promise<Array<{ id: string; name: string }>> {
  const res = await request.get(`/api/projects/${projectId}/board/phases`).expect(200);
  return (res.body as Array<{ id: string; epic_id: string; name: string }>).filter(
    (p) => p.epic_id === epicId,
  );
}

beforeAll(async () => {
  request = await getRequest();
  const project = await createProject();
  projectId = project.id as string;
});

describe('POST /board/cards — auto-phase on epic link', () => {
  it('materializes a default phase when linking a card to a phase-less epic', async () => {
    const epicId = await createEpic('Fresh epic');
    expect(await phasesForEpic(epicId)).toHaveLength(0);

    const card = await createCard(projectId, { title: 'auto-phase-create', epicId });
    expect((card as { epic_id: string }).epic_id).toBe(epicId);
    expect((card as { phase_id: string | null }).phase_id).not.toBeNull();

    const phases = await phasesForEpic(epicId);
    expect(phases).toHaveLength(1);
    expect(phases[0].name).toBe('Phase 1');
    expect((card as { phase_id: string }).phase_id).toBe(phases[0].id);
  });

  it('joins the existing phase when the epic already has one', async () => {
    const epicId = await createEpic('One-phase epic');
    const phaseId = await createPhase(epicId, 'Only phase');

    const card = await createCard(projectId, { title: 'auto-phase-existing', epicId });
    expect((card as { phase_id: string }).phase_id).toBe(phaseId);
    // No extra phase was created.
    expect(await phasesForEpic(epicId)).toHaveLength(1);
  });

  it('joins the first phase by position for a multi-phase epic', async () => {
    const epicId = await createEpic('Multi-phase epic');
    const first = await createPhase(epicId, 'Phase A');
    await createPhase(epicId, 'Phase B');

    const card = await createCard(projectId, { title: 'auto-phase-first', epicId });
    expect((card as { phase_id: string }).phase_id).toBe(first);
  });

  it('respects an explicit phaseId and does not override it', async () => {
    const epicId = await createEpic('Explicit-phase epic');
    await createPhase(epicId, 'Phase X');
    const target = await createPhase(epicId, 'Phase Y');

    const card = await createCard(projectId, { title: 'explicit-phase', epicId, phaseId: target });
    expect((card as { phase_id: string }).phase_id).toBe(target);
  });

  it('leaves an unlinked card (no epic) phase-less', async () => {
    const card = await createCard(projectId, { title: 'no-epic-no-phase' });
    expect((card as { epic_id: string | null }).epic_id).toBeNull();
    expect((card as { phase_id: string | null }).phase_id).toBeNull();
  });
});

describe('epic-linked cards never land in a past phase', () => {
  async function moveTo(cardId: string, columnName: string): Promise<void> {
    const board = await request.get(`/api/projects/${projectId}/board`).expect(200);
    const column = (board.body as { columns: Array<{ id: string; name: string }> }).columns.find(
      (c) => c.name === columnName,
    );
    await request
      .post(`/api/projects/${projectId}/board/cards/${cardId}/move`)
      .send({ columnId: column!.id, position: 0 })
      .expect(200);
  }

  // Phase A is finished and phase B has a card in flight: the epic is on B.
  async function epicPastPhaseA(): Promise<{ epicId: string; phaseA: string; phaseB: string }> {
    const tag = Math.random().toString(36).slice(2);
    const epicId = await createEpic(`Sequential ${tag}`);
    const phaseA = await createPhase(epicId, 'Phase A');
    const phaseB = await createPhase(epicId, 'Phase B');
    await createPhase(epicId, 'Phase C');
    const a = await createCard(projectId, { title: `a-done ${tag}`, epicId, phaseId: phaseA });
    await moveTo(a.id as string, 'Done');
    const b = await createCard(projectId, { title: `b-wip ${tag}`, epicId, phaseId: phaseB });
    await moveTo(b.id as string, 'In Progress');
    return { epicId, phaseA, phaseB };
  }

  it('POST with only epicId joins the current phase, not the finished first one', async () => {
    const { epicId, phaseB } = await epicPastPhaseA();
    const card = await createCard(projectId, { title: `late-follow-up ${Math.random()}`, epicId });
    expect((card as { phase_id: string }).phase_id).toBe(phaseB);
  });

  it('POST with an explicit past phaseId is redirected to the current phase', async () => {
    const { epicId, phaseA, phaseB } = await epicPastPhaseA();
    const card = await createCard(projectId, {
      title: `late-explicit ${Math.random()}`,
      epicId,
      phaseId: phaseA,
    });
    expect((card as { phase_id: string }).phase_id).toBe(phaseB);
  });

  it('POST with an explicit upcoming phaseId is kept', async () => {
    const epicId = await createEpic(`Upcoming ${Math.random()}`);
    const phaseA = await createPhase(epicId, 'Phase A');
    const phaseB = await createPhase(epicId, 'Phase B');
    const a = await createCard(projectId, { title: 'a-wip', epicId, phaseId: phaseA });
    await moveTo(a.id as string, 'In Progress');
    const card = await createCard(projectId, { title: 'next-phase', epicId, phaseId: phaseB });
    expect((card as { phase_id: string }).phase_id).toBe(phaseB);
  });

  it('linking an existing card to the epic joins the current phase', async () => {
    const { epicId, phaseB } = await epicPastPhaseA();
    const card = await createCard(projectId, { title: `link-late ${Math.random()}` });
    const res = await request
      .post(`/api/projects/${projectId}/board/cards/${card.id as string}/epic`)
      .send({ epicId })
      .expect(200);
    expect((res.body as { phase_id: string }).phase_id).toBe(phaseB);
  });
});

describe('PUT /board/cards/:id — auto-phase reconciliation', () => {
  it('auto-phases a card when an epic is set without a phase', async () => {
    const epicId = await createEpic('Put-set-epic');
    const phaseId = await createPhase(epicId, 'Put phase');
    const card = await createCard(projectId, { title: 'put-auto-phase' });
    expect((card as { phase_id: string | null }).phase_id).toBeNull();

    const res = await request
      .put(`/api/projects/${projectId}/board/cards/${card.id as string}`)
      .send({ epicId })
      .expect(200);
    const updated = res.body as { epic_id: string; phase_id: string };
    expect(updated.epic_id).toBe(epicId);
    expect(updated.phase_id).toBe(phaseId);
  });

  it('drops a stale phase and re-phases when the epic changes', async () => {
    const epicA = await createEpic('Swap-A');
    const phaseA = await createPhase(epicA, 'A phase');
    const epicB = await createEpic('Swap-B');
    const phaseB = await createPhase(epicB, 'B phase');

    const card = await createCard(projectId, { title: 'epic-swap', epicId: epicA });
    expect((card as { phase_id: string }).phase_id).toBe(phaseA);

    // Move to epic B with no phaseId — the epic-A phase is stale and must be
    // replaced by epic B's phase, never left pointing across epics.
    const res = await request
      .put(`/api/projects/${projectId}/board/cards/${card.id as string}`)
      .send({ epicId: epicB })
      .expect(200);
    const updated = res.body as { epic_id: string; phase_id: string };
    expect(updated.epic_id).toBe(epicB);
    expect(updated.phase_id).toBe(phaseB);
  });

  it('clears the phase when the epic is cleared', async () => {
    const epicId = await createEpic('Clear-epic');
    await createPhase(epicId, 'Clear phase');
    const card = await createCard(projectId, { title: 'clear-epic-phase', epicId });
    expect((card as { phase_id: string | null }).phase_id).not.toBeNull();

    const res = await request
      .put(`/api/projects/${projectId}/board/cards/${card.id as string}`)
      .send({ epicId: null })
      .expect(200);
    const updated = res.body as { epic_id: string | null; phase_id: string | null };
    expect(updated.epic_id).toBeNull();
    expect(updated.phase_id).toBeNull();
  });

  it('honors an explicit phaseId: null clear even while an epic stays linked', async () => {
    const epicId = await createEpic('Explicit-clear');
    await createPhase(epicId, 'Some phase');
    const card = await createCard(projectId, { title: 'explicit-clear-phase', epicId });
    expect((card as { phase_id: string | null }).phase_id).not.toBeNull();

    const res = await request
      .put(`/api/projects/${projectId}/board/cards/${card.id as string}`)
      .send({ phaseId: null })
      .expect(200);
    const updated = res.body as { epic_id: string; phase_id: string | null };
    expect(updated.epic_id).toBe(epicId);
    expect(updated.phase_id).toBeNull();
  });
});

describe('POST /board/cards/:id/epic — auto-phase on link/unlink', () => {
  it('resolves a phase when linking a card to an epic', async () => {
    const epicId = await createEpic('Link-epic');
    const phaseId = await createPhase(epicId, 'Link phase');
    const card = await createCard(projectId, { title: 'link-endpoint-phase' });

    const res = await request
      .post(`/api/projects/${projectId}/board/cards/${card.id as string}/epic`)
      .send({ epicId })
      .expect(200);
    const updated = res.body as { epic_id: string; phase_id: string };
    expect(updated.epic_id).toBe(epicId);
    expect(updated.phase_id).toBe(phaseId);
  });

  it('clears the phase when unlinking the epic', async () => {
    const epicId = await createEpic('Unlink-epic');
    await createPhase(epicId, 'Unlink phase');
    const card = await createCard(projectId, { title: 'unlink-endpoint-phase', epicId });
    expect((card as { phase_id: string | null }).phase_id).not.toBeNull();

    const res = await request
      .post(`/api/projects/${projectId}/board/cards/${card.id as string}/epic`)
      .send({ epicId: null })
      .expect(200);
    const updated = res.body as { epic_id: string | null; phase_id: string | null };
    expect(updated.epic_id).toBeNull();
    expect(updated.phase_id).toBeNull();
  });

  it('re-phases into the target epic when moving between epics', async () => {
    const epicA = await createEpic('Move-src');
    await createPhase(epicA, 'src phase');
    const epicB = await createEpic('Move-dst');
    const phaseB = await createPhase(epicB, 'dst phase');
    const card = await createCard(projectId, { title: 'move-endpoint-phase', epicId: epicA });

    const res = await request
      .post(`/api/projects/${projectId}/board/cards/${card.id as string}/epic`)
      .send({ epicId: epicB })
      .expect(200);
    const updated = res.body as { epic_id: string; phase_id: string };
    expect(updated.epic_id).toBe(epicB);
    expect(updated.phase_id).toBe(phaseB);
  });
});

describe('server code that files its own cards', () => {
  it('links them to an epic only through linkCardToEpic', () => {
    const serverDir = path.resolve(import.meta.dirname, '..');
    const offenders = readdirSync(serverDir, { recursive: true, encoding: 'utf8' })
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
      .filter((f) => !/(^|[\\/])(node_modules|test)[\\/]/.test(f))
      .filter((f) => f !== path.join('routes', 'board.ts'))
      .filter((f) =>
        /updateKanbanCardEpic\s*\.run/.test(readFileSync(path.join(serverDir, f), 'utf8')),
      );
    expect(
      offenders,
      'updateKanbanCardEpic leaves the card outside every phase; call linkCardToEpic from routes/board.ts',
    ).toEqual([]);
  });
});
