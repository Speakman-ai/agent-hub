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
    const skillsRoot = resolveProjectSkillsDir(project);
    // Resolve the agent's allowlist from the project we already hold (the
    // authoritative record). Access boundary: if the agent can't be resolved
    // from its project, fail CLOSED (empty allowlist → no skills → no
    // credentials) rather than granting every skill's credentials. A resolved
    // agent with no `allowedSkills` is legitimately unrestricted (`null`).
    const spawningAgent = project.agents?.find((a) => a.id === agentId);
    const allowedSkills: string[] | null = spawningAgent
      ? (spawningAgent.allowedSkills ?? null)
      : [];
    const enabled = listEnabledSkills(
      agentId,
      skillsRoot,
      widenAllowedSkills(allowedSkills, opts.extraSkills ?? null),
      opts.extraSkills?.pinned ?? [],
    );
    const skillIds = enabled.map((s) => s.id);
    const allowedKeysBySkillId = new Map<string, ReadonlySet<string>>();
    for (const skillId of skillIds) {
      const schema = readCredentialsSchemaForSkill(skillId, {
        projectSkillsDirs: skillSchemaDirs(skillsRoot, opts.extraSkills, skillId),
      });
      // Malformed frontmatter → empty allowlist: refuse to leak unverified
      // env vars from a row whose declaration we can't trust right now.
      if (schema.error) {
        allowedKeysBySkillId.set(skillId, new Set());
        continue;
      }
      allowedKeysBySkillId.set(skillId, new Set(schema.credentials.map((c) => c.name)));
    }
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
