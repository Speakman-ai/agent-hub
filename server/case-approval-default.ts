/**
 * What a new session's `acceptance_case_approval` starts with: its project's
 * `acceptanceCasesApproval`. The `createSession` statement in db.ts reads it, so
 * no way of creating a session can skip it. Projects live outside the database,
 * so the server wires the lookup in at startup.
 */
import {
  acceptanceCaseSettings,
  type AcceptanceCaseApproval,
  type AcceptanceCaseProjectSettings,
} from '../shared/utils/acceptanceCases.js';

type ProjectOfAgent = (agentId: string) => AcceptanceCaseProjectSettings | null | undefined;
let projectOfAgent: ProjectOfAgent | null = null;

export function setCaseApprovalDefaultLookup(lookup: ProjectOfAgent | null): void {
  projectOfAgent = lookup;
}

export function defaultCaseApproval(agentId: unknown): AcceptanceCaseApproval {
  try {
    const project = typeof agentId === 'string' ? projectOfAgent?.(agentId) : null;
    return acceptanceCaseSettings(project).approval;
  } catch {
    return acceptanceCaseSettings(null).approval;
  }
}
