import type { ProductionDatabaseWire } from './productionDatabase.js';

/** A ready database with one restored beside it, for the tests of both clients. */
export function productionDatabaseExample(
  over: Partial<ProductionDatabaseWire> = {},
): ProductionDatabaseWire {
  return {
    state: 'ready',
    detail: null,
    sizeBytes: 512 * 1024 ** 2,
    limitBytes: 5 * 1024 ** 3,
    measuredAt: '2026-12-30T10:00:00.000Z',
    backup: {
      from: '2026-12-16T10:00:00.000Z',
      to: '2026-12-30T10:00:00.000Z',
      retentionDays: 14,
    },
    drill: {
      ok: true,
      detail: 'Read 5 rows in 2 tables.',
      at: '2026-12-28T03:00:00.000Z',
    },
    databases: [
      {
        id: 'd1',
        active: true,
        inUse: true,
        restoredTo: null,
        createdAt: '2026-12-01T00:00:00.000Z',
      },
      {
        ...{ id: 'd2', active: false, inUse: false, createdAt: '2026-12-29T00:00:00.000Z' },
        restoredTo: '2026-12-28T12:30:00.000Z',
      },
    ],
    restores: [
      {
        ...{ id: 'r1', state: 'ready', restoreTo: '2026-12-28T12:30:00.000Z', detail: null },
        startedAt: '2026-12-29T00:00:00.000Z',
        finishedAt: '2026-12-29T00:40:00.000Z',
      },
    ],
    password: { changedAt: '2026-12-01T00:00:00.000Z', state: 'settled' },
    canManage: true,
    ...over,
  };
}

/** What both clients show for it, by the key of the field. */
export const PRODUCTION_DATABASE_EXAMPLE_FIELDS: Record<string, string> = {
  status: 'Ready',
  size: '512 MiB of 5 GiB (10%)',
  backup:
    '2026-12-30 10:00:00 UTC. Can be restored to any second since 2026-12-16 10:00:00 UTC; kept for 14 days.',
  drill: 'Passed 2026-12-28 03:00:00 UTC. Read 5 rows in 2 tables.',
  password: 'Set 2026-12-01 00:00:00 UTC',
};
