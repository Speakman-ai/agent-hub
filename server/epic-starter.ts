/** Names for the recorded start of an epic (`epic-plan-approval.ts`). */
import type { EpicStartRow } from './epic-plan-approval.js';
import { findAgent } from './project-model.js';
import { getUserById } from './users-store.js';
import type { EpicStartedBy } from '../shared/utils/epicStartedBy.js';

export function epicStarter(start: EpicStartRow): EpicStartedBy {
  const found = start.agent_id ? findAgent(start.agent_id) : null;
  return {
    agent: start.agent_started ? { id: start.agent_id, name: found?.agent.name ?? null } : null,
    person: start.approved_by
      ? { id: start.approved_by, name: getUserById(start.approved_by)?.username ?? null }
      : null,
  };
}
