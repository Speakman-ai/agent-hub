import { registerAutomaticWorkCheck } from '../project-autonomy.js';
import type { ProjectAutonomy } from '../../shared/utils/projectAutonomy.js';

/** A project's stored self-running option. */
export function autonomy(over: Partial<ProjectAutonomy> = {}): ProjectAutonomy {
  return {
    enabled: true,
    level: 'self_running',
    ownerUserId: 'owner-1',
    paused: false,
    pausedReason: null,
    pausedAt: null,
    ...over,
  };
}

export const PAUSED = autonomy({ paused: true, pausedAt: '2026-12-30T00:00:00.000Z' });

/** Refuse all automatic work while `run` goes on, to show a project that is not asked. */
export async function withEverythingRefused<T>(run: () => Promise<T> | T): Promise<T> {
  const remove = registerAutomaticWorkCheck('test_refuses_all', () => 'test_refused');
  try {
    return await run();
  } finally {
    remove();
  }
}
