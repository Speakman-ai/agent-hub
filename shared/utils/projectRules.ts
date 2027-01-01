/**
 * Wire types for a project's committed rules. The server owns discovery and
 * parsing (`server/project-rules.ts`); web and mobile use these to list rules
 * in project settings.
 *
 * Sources and how each rule is named (names are unique across sources):
 *
 *   agent-hub  `.agent-hub/rules/**\/*.md`   path relative to the dir, no extension: `style/react`
 *   cursor     `.cursor/rules/**\/*.mdc`     `cursor:` + relative path, no extension: `cursor:git-hosted`
 *   claude     `.claude/rules/**\/*.md`      `claude:` + relative path, no extension: `claude:testing`
 *   claude-md  repo-root `CLAUDE.md`         `CLAUDE.md`
 *   agents-md  repo-root `AGENTS.md`         `AGENTS.md`
 *   personal   a user's rule in the Hub DB   `personal:` + its name: `personal:terse-commits`
 *              (path is empty; personal rules never live in the repo)
 *
 * Path separators in names are always `/`.
 */

export const PROJECT_RULES_DIR = '.agent-hub/rules';

export type ProjectRuleSource =
  | 'agent-hub'
  | 'cursor'
  | 'claude'
  | 'claude-md'
  | 'agents-md'
  | 'personal';

export const PERSONAL_RULE_PREFIX = 'personal:';

/** Largest personal rule body, in UTF-8 bytes. */
export const PERSONAL_RULE_MAX_BODY_BYTES = 32 * 1024;

/**
 * How a rule enters a session, same as Cursor:
 * - `always`: alwaysApply is true; the body rides every turn.
 * - `auto`: globs set; attached when a matching file is in play.
 * - `agent`: description only; listed in an index, loaded on request.
 * - `manual`: neither; loaded only when the user names it with `@name`.
 */
export type ProjectRuleMode = 'always' | 'auto' | 'agent' | 'manual';

/** The mode a rule's fields give it, in the order the list above checks them. */
export function deriveRuleMode(fields: {
  alwaysApply: boolean;
  globs: readonly string[];
  description: string | null | undefined;
}): ProjectRuleMode {
  if (fields.alwaysApply) return 'always';
  if (fields.globs.length > 0) return 'auto';
  if (fields.description && fields.description.trim()) return 'agent';
  return 'manual';
}

/** Total always-on rule text, in UTF-8 bytes, above which a session is warned. */
export const ALWAYS_RULES_WARN_BYTES = 12 * 1024;

export interface ProjectRuleSummary {
  /** Unique name, see the naming scheme above. */
  name: string;
  source: ProjectRuleSource;
  /** Repo-relative path with `/` separators, e.g. `.cursor/rules/x.mdc`. */
  path: string;
  description: string | null;
  /** Path globs from `globs`, or Claude's `paths` alias. Braces are kept unexpanded. */
  globs: string[];
  alwaysApply: boolean;
  mode: ProjectRuleMode;
  /** UTF-8 byte length of the body. */
  bytes: number;
  /** Set when the frontmatter failed to parse; the rule then loads as `manual`. */
  parseError: string | null;
}

export interface ProjectRule extends ProjectRuleSummary {
  /** Rule text with the frontmatter removed. */
  body: string;
}

/** A file that was skipped entirely (symlink escape, too large, unreadable, name clash). */
export interface ProjectRuleLoadError {
  path: string;
  message: string;
}

/** `GET /api/projects/:projectId/rules` response. */
export interface ProjectRulesResponse {
  project_id: string;
  session_id: string | null;
  rules: ProjectRuleSummary[];
  errors: ProjectRuleLoadError[];
}

/** `GET /api/projects/:projectId/rules/:name` response. */
export interface ProjectRuleResponse {
  project_id: string;
  session_id: string | null;
  rule: ProjectRule;
}

/**
 * One of the caller's personal rules as `/api/me/rules` returns it. Stored in
 * the Hub, never in the repo; applies only to sessions the user owns.
 */
export interface PersonalRule {
  id: string;
  /** Null means every project of the user. */
  projectId: string | null;
  /** Bare name, unique per (user, project); prompts see it as `personal:<name>`. */
  name: string;
  description: string | null;
  globs: string[];
  alwaysApply: boolean;
  mode: ProjectRuleMode;
  body: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

/** Body for creating a personal rule; `projectId` null means all of the caller's projects. */
export interface PersonalRuleInput {
  projectId?: string | null;
  name: string;
  description?: string | null;
  /** A list, or one comma-separated string the server splits (commas inside `{}` stay). */
  globs?: string | string[];
  alwaysApply?: boolean;
  body: string;
  enabled?: boolean;
}

/** `GET /api/me/rules` response. */
export interface PersonalRulesResponse {
  rules: PersonalRule[];
}

/**
 * Why a rule attaches to a file: `always` rules attach to every file, `glob`
 * rules because one of their globs matches it.
 */
export interface RuleMatch {
  name: string;
  source: ProjectRuleSource;
  /** Repo-relative file of a committed rule; '' for a personal rule. */
  path: string;
  mode: ProjectRuleMode;
  reason: 'always' | 'glob';
  /** The first glob that matched, for `glob`. */
  glob: string | null;
  bytes: number;
}

/** `GET /api/projects/:projectId/rule-match?path=` response. */
export interface RuleMatchResponse {
  project_id: string;
  session_id: string | null;
  /** The tested path, normalized to repo-relative with `/` separators. */
  path: string;
  rules: RuleMatch[];
}

const RULE_MODE_LABELS: Record<ProjectRuleMode, { label: string; hint: string }> = {
  always: { label: 'Always', hint: 'Loaded on every turn.' },
  auto: {
    label: 'Auto-attached',
    hint: 'Loaded when a file matching its globs is in play, otherwise listed in the rules index.',
  },
  agent: {
    label: 'Agent requested',
    hint: 'Listed in the rules index by its description; the agent loads it when it fits the task.',
  },
  manual: { label: 'Manual', hint: 'Loaded only when you type @name in the composer.' },
};

export function ruleModeLabel(mode: ProjectRuleMode): string {
  return RULE_MODE_LABELS[mode]?.label ?? mode;
}

/** One sentence on what a mode means for when the rule loads. */
export function ruleModeHint(mode: ProjectRuleMode): string {
  return RULE_MODE_LABELS[mode]?.hint ?? '';
}

/** UTF-8 byte length, the unit every rule size and cap is measured in. */
export function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** The `.agent-hub/rules` file a personal rule becomes when proposed to the project. */
export function proposedRuleFile(
  rule: Pick<PersonalRule, 'name' | 'description' | 'globs' | 'alwaysApply' | 'body'>,
): { path: string; content: string } {
  const fm: string[] = [];
  if (rule.description) fm.push(`description: ${JSON.stringify(rule.description)}`);
  if (rule.globs.length > 0) {
    fm.push('globs:', ...rule.globs.map((g) => `  - ${JSON.stringify(g)}`));
  }
  fm.push(`alwaysApply: ${rule.alwaysApply ? 'true' : 'false'}`);
  const body = rule.body.endsWith('\n') ? rule.body : `${rule.body}\n`;
  return {
    path: `${PROJECT_RULES_DIR}/${rule.name}.md`,
    content: `---\n${fm.join('\n')}\n---\n${body}`,
  };
}

/**
 * Prompt for the Build session that commits a personal rule to the project.
 * The file content goes in a fence that is longer than any backtick run in the body.
 */
export function proposeRuleSessionPrompt(
  rule: Pick<PersonalRule, 'name' | 'description' | 'globs' | 'alwaysApply' | 'body'>,
): string {
  const file = proposedRuleFile(rule);
  const longest = Math.max(0, ...(file.content.match(/`+/g) ?? []).map((m) => m.length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return [
    `Add my personal rule "${rule.name}" to this project's committed rules.`,
    '',
    `Create \`${file.path}\` with exactly this content:`,
    '',
    `${fence}markdown`,
    file.content.replace(/\n$/, ''),
    fence,
    '',
    `If \`${file.path}\` already exists, stop and tell me instead of overwriting it.`,
    'Check that the frontmatter parses (GET /api/projects/<projectId>/rules?sessionId=<this session> lists the rule with no parseError), then commit the file on this session branch with a short message. Change nothing else.',
  ].join('\n');
}

/**
 * Total bytes of always-on rules a session in this project carries: committed
 * ones plus the caller's enabled personal ones. A project rule and an
 * all-project rule with the same name count once, as the session does.
 */
export function alwaysOnBytes(
  committed: readonly ProjectRuleSummary[],
  personal: readonly PersonalRule[],
): number {
  let total = 0;
  for (const r of committed) if (r.mode === 'always') total += r.bytes;
  const byName = new Map<string, PersonalRule>();
  for (const r of personal) {
    if (!r.enabled) continue;
    const seen = byName.get(r.name);
    if (!seen || (seen.projectId === null && r.projectId !== null)) byName.set(r.name, r);
  }
  for (const r of byName.values()) if (r.mode === 'always') total += utf8Bytes(r.body);
  return total;
}

const NON_BUILD_ROLES = new Set([
  ...['qa', 'product', 'outreach', 'reviewer', 'docs', 'skill-builder'],
]);

/**
 * The agent a Propose to project Build session runs as: the dev agent, else
 * the first agent whose role builds. Null on a workflow project, which has no
 * Build sessions, or when no agent qualifies.
 */
export function proposeAgentIdFor(
  project:
    | { mode?: string | null; agents?: { id: string; role?: string | null }[] | null }
    | null
    | undefined,
): string | null {
  if (!project || project.mode === 'workflow') return null;
  const agents = project.agents ?? [];
  const role = (a: { role?: string | null }) => (a.role ?? '').trim().toLowerCase();
  const dev = agents.find((a) => role(a) === 'dev');
  if (dev) return dev.id;
  return agents.find((a) => !NON_BUILD_ROLES.has(role(a)))?.id ?? null;
}
