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

/** `GET /api/me/rules` response. */
export interface PersonalRulesResponse {
  rules: PersonalRule[];
}
