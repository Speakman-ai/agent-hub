/**
 * Where a recorded flow's run gets placeholder values from on this server:
 * a credential request of the session (agenthub:credential-request), or a
 * credential the session owner stored for a skill. The local server reads
 * them for its own sessions; the Hub reads them for a desktop-run session
 * when its machine asks (hub-flow-secrets.ts).
 *
 * Results carry values only on success. Errors name the request or the
 * skill key, never a value, since they reach the agent's observation.
 */
import { nameDict } from '../shared/utils/nameDict.js';
import type { FlowSecretErrorCode } from '../shared/utils/desktopRunnerProtocol.js';
import type { Project } from './types.js';
import { declaredSkillCredentialKeys } from './skill-credentials-spawn.js';
import type { ServerAgentSkillScope } from './server-agent-skills.js';
import { readUserSkillCredentialValue } from './skill-credentials-store.js';
import {
  consumeSessionCredentialRequest,
  getSessionCredentialRequestStatus,
} from './session-credential-requests.js';

export type FlowSecretLookup =
  | { ok: true; values: Record<string, string> }
  | { ok: false; code: FlowSecretErrorCode; error: string };

/** The key a skill credential's value travels under. */
export function skillValueKey(skill: string, key: string): string {
  return `${skill}/${key}`;
}

/** The values the person submitted for a session's credential request, by field key. */
export function consumeCredentialRequestForFlow(
  sessionId: string,
  requestId: string,
): FlowSecretLookup {
  const named = JSON.stringify(requestId);
  try {
    const status = getSessionCredentialRequestStatus(sessionId, requestId);
    if (!status) {
      return {
        ok: false,
        code: 'missing',
        error: `Credential request ${named} has not been submitted for this session.`,
      };
    }
    if (status.status === 'expired') {
      return {
        ok: false,
        code: 'expired',
        error: `Credential request ${named} expired. Ask the person again with a new agenthub:credential-request.`,
      };
    }
    const consumed = consumeSessionCredentialRequest(sessionId, requestId);
    if (!consumed) {
      // Expired (or deleted) between the two reads.
      return {
        ok: false,
        code: 'expired',
        error: `Credential request ${named} expired. Ask the person again with a new agenthub:credential-request.`,
      };
    }
    return { ok: true, values: consumed.values };
  } catch {
    return { ok: false, code: 'failed', error: `Credential request ${named} could not be read.` };
  }
}

/**
 * The owner's stored values for skill credential keys. Each skill must be
 * enabled for the session (its agent's skills plus a Server Agent session's
 * added ones) and declare the key: the boundary spawn draws, from the same
 * function; a missing value is an error naming
 * the key, never an empty value.
 */
export function readSkillCredentialsForFlow(opts: {
  ownerId: string | null;
  agentId: string;
  project: Project | null;
  /** The session's added skills (a Server Agent session's), as spawn uses them. */
  extraSkills?: ServerAgentSkillScope | null;
  refs: Array<{ skill: string; key: string }>;
  /** Tests. */
  declared?: typeof declaredSkillCredentialKeys;
  readValue?: (userId: string, skillId: string, key: string) => string | null;
}): FlowSecretLookup {
  const { ownerId, project } = opts;
  if (!ownerId || !project) {
    return {
      ok: false,
      code: 'refused',
      error: 'This session has no owner whose skill credentials could be read.',
    };
  }
  const read = opts.readValue ?? readUserSkillCredentialValue;
  try {
    const keysBySkill = (opts.declared ?? declaredSkillCredentialKeys)({
      agentId: opts.agentId,
      project,
      extraSkills: opts.extraSkills ?? null,
    });
    const values = nameDict<string>();
    for (const { skill, key } of opts.refs) {
      const named = `${skill}/${key}`;
      const keys = keysBySkill.get(skill);
      if (!keys) {
        return {
          ok: false,
          code: 'undeclared',
          error: `Skill ${JSON.stringify(skill)} is not enabled for this agent, so ${named} cannot be used.`,
        };
      }
      if (!keys.has(key)) {
        return {
          ok: false,
          code: 'undeclared',
          error: `Skill ${JSON.stringify(skill)} does not declare the credential ${key}${keys.size ? ` (it declares ${[...keys].join(', ')})` : ''}.`,
        };
      }
      const value = read(ownerId, skill, key);
      if (!value) {
        return {
          ok: false,
          code: 'not_stored',
          error: `No value is stored for ${named}. The person adds it under Settings, My Skill Credentials.`,
        };
      }
      values[skillValueKey(skill, key)] = value;
    }
    return { ok: true, values };
  } catch {
    return { ok: false, code: 'failed', error: 'The skill credentials could not be read.' };
  }
}
