import { logToolError } from './tool-errors.js';
import type { Project } from './types.js';
import { listEnabledSkills } from './agent-skills-list.js';
import {
  skillSchemaDirs,
  widenAllowedSkills,
  type ServerAgentSkillScope,
} from './server-agent-skills.js';
import { mergeDecryptedSkillCredentialsIntoEnv } from './skill-credentials-store.js';
import { readCredentialsSchemaForSkill } from './skill-credentials-resolve.js';
import { mergeSkillOptionSpawnEnv } from './skill-options-spawn.js';
import { resolveProjectSkillsDir } from './project-model.js';

/**
 * The credential keys each skill enabled for the agent declares, resolved the
 * way spawn resolves them: the agent's allowlist (fail closed when the agent
 * is not in its project) widened by a Server Agent session's added skills,
 * and each schema read from the project skill store, the pinned skill's own
 * project, bundled defaults, then the registry. A skill whose declaration is
 * malformed maps to no keys. Every path that hands out skill credentials uses
 * this, so they all draw the same boundary.
 */
export function declaredSkillCredentialKeys(opts: {
  agentId: string;
  project: Project;
  extraSkills?: ServerAgentSkillScope | null;
}): Map<string, ReadonlySet<string>> {
  const { agentId, project } = opts;
  const skillsRoot = resolveProjectSkillsDir(project);
  const spawningAgent = project.agents?.find((a) => a.id === agentId);
  const allowedSkills: string[] | null = spawningAgent ? (spawningAgent.allowedSkills ?? null) : [];
  const enabled = listEnabledSkills(
    agentId,
    skillsRoot,
    widenAllowedSkills(allowedSkills, opts.extraSkills ?? null),
    opts.extraSkills?.pinned ?? [],
  );
  const out = new Map<string, ReadonlySet<string>>();
  for (const { id } of enabled) {
    const schema = readCredentialsSchemaForSkill(id, {
      projectSkillsDirs: skillSchemaDirs(skillsRoot, opts.extraSkills, id),
    });
    out.set(id, schema.error ? new Set() : new Set(schema.credentials.map((c) => c.name)));
  }
  return out;
}

/**
 * Injects per-user skill credential env vars for every skill currently enabled
 * for the agent (project + default merge, minus overrides). Best-effort: logs
 * soft TOOL_ERROR-shaped line on failure without blocking spawn.
 *
 * Crucial invariant: rows are gated by the credential schema *resolved for
 * the spawning agent's project skill store (`project-skills/<projectId>/<id>/SKILL.md` →
 * bundled default → registry — same priority as `listEnabledSkills` /
 * `GET /api/agents/:agentId/skills/:skillId`). A key accepted via project B's
 * forked SKILL.md must NOT show up in project A's spawn env, even though the
 * row is keyed only on `(user_id, skill_id, key_name)` in storage.
 */
export function mergeSkillCredentialSpawnEnv(
  base: NodeJS.ProcessEnv,
  opts: {
    ownerId: string | null;
    agentId: string;
    project: Project;
    /** Server Agent additions: widen the allowlist and resolve pinned project skills. */
    extraSkills?: ServerAgentSkillScope | null;
  },
): void {
  const { ownerId, agentId, project } = opts;
  if (!ownerId) return;
  try {
    const allowedKeysBySkillId = declaredSkillCredentialKeys({
      agentId,
      project,
      extraSkills: opts.extraSkills ?? null,
    });
    const skillIds = [...allowedKeysBySkillId.keys()];
    mergeDecryptedSkillCredentialsIntoEnv(ownerId, skillIds, base, allowedKeysBySkillId);
  } catch (err) {
    const summary = (err as Error).message
      .replace(/[\r\n|]+/g, ' ')
      .trim()
      .slice(0, 200);
    const meta = JSON.stringify({
      v: 2,
      sev: 'soft',
      resolution: 'recovered',
      tags: ['skill-credentials', 'spawn'],
    });
    logToolError(
      `TOOL_ERROR | ${new Date().toISOString()} | skill-credentials | spawn merge | error | ${summary} | ${meta}`,
      { projectId: project.id, agentId, sessionId: base.AGENT_HUB_SESSION_ID },
    );
  }
  // Umbrella parity: every spawn path that injects per-user skill credentials
  // also injects per-user skill OPTION env vars (owner-curated enums like
  // dev/prod). Kept as its own try/catch so an options failure never masks a
  // successful credential merge and vice-versa.
  mergeSkillOptionSpawnEnv(base, opts);
}
