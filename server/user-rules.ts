/**
 * Personal rules: per-user rules stored in the Hub DB, never in the repo.
 * They use the same activation modes as committed rules (`project-rules.ts`)
 * and reach a session only through the Hub-built prompt, and only when the
 * session is owned by the rule's user.
 *
 * A rule with `projectId: null` applies to every project of its user. A rule
 * for a project is stored under the Server-scoped project id, so on a desktop
 * install with several Servers a rule for project `x` on one Server is not
 * seen from another.
 */
import { v4 as uuidv4 } from 'uuid';
import { getActiveOrgId, getOrgsDb } from './orgs.js';
import { ruleMode, splitGlobList } from './project-rules.js';
import {
  describeProfileProjectId,
  serverScopedProfileProjectId,
} from './desktop/server-profile-scope.js';
import {
  PERSONAL_RULE_MAX_BODY_BYTES,
  PERSONAL_RULE_PREFIX,
  type PersonalRule,
  type ProjectRule,
} from '../shared/utils/projectRules.js';

export const PERSONAL_RULE_NAME_MAX = 100;
export const PERSONAL_RULE_DESCRIPTION_MAX = 1000;
export const PERSONAL_RULE_MAX_GLOBS = 50;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;

interface UserRuleRow {
  id: string;
  user_id: string;
  project_id: string | null;
  name: string;
  description: string | null;
  globs_json: string;
  always_apply: number;
  body: string;
  enabled: number;
  created_at: string;
  updated_at: string;
}

export class UserRuleValidationError extends Error {}
export class UserRuleConflictError extends Error {}

export interface UserRuleCreateInput {
  projectId?: string | null;
  name: string;
  description?: string | null;
  globs?: string | string[];
  alwaysApply?: boolean;
  body: string;
  enabled?: boolean;
}

export type UserRuleUpdateInput = Partial<Omit<UserRuleCreateInput, 'projectId'>>;

function parseGlobs(json: string): string[] {
  try {
    const v: unknown = JSON.parse(json);
    return Array.isArray(v) ? v.filter((g): g is string => typeof g === 'string') : [];
  } catch {
    return [];
  }
}

function toRule(row: UserRuleRow): PersonalRule {
  const globs = parseGlobs(row.globs_json);
  const alwaysApply = row.always_apply === 1;
  const description = row.description;
  return {
    id: row.id,
    projectId:
      row.project_id === null ? null : describeProfileProjectId(row.project_id, '').projectId,
    name: row.name,
    description,
    globs,
    alwaysApply,
    mode: ruleMode({ alwaysApply, globs, description }),
    body: row.body,
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function inServer(row: UserRuleRow, serverId: string): boolean {
  return row.project_id === null || describeProfileProjectId(row.project_id, serverId).inServer;
}

function normalizeName(name: unknown): string {
  if (typeof name !== 'string') throw new UserRuleValidationError('name is required');
  const n = name.trim();
  if (!n || n.length > PERSONAL_RULE_NAME_MAX || !NAME_RE.test(n)) {
    throw new UserRuleValidationError(
      `name must be 1-${PERSONAL_RULE_NAME_MAX} characters of letters, digits, ".", "_", "-", with "/" between parts`,
    );
  }
  return n;
}

function normalizeDescription(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new UserRuleValidationError('description must be a string');
  const d = value.trim();
  if (d.length > PERSONAL_RULE_DESCRIPTION_MAX) {
    throw new UserRuleValidationError(
      `description must be at most ${PERSONAL_RULE_DESCRIPTION_MAX} characters`,
    );
  }
  return d || null;
}

/** A glob list, or one string of comma-separated globs as Cursor writes them. */
export function normalizeGlobs(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  let globs: string[];
  if (typeof value === 'string') globs = splitGlobList(value);
  else if (Array.isArray(value) && value.every((g) => typeof g === 'string')) {
    globs = value.map((g) => g.trim()).filter(Boolean);
  } else {
    throw new UserRuleValidationError('globs must be a string or a list of strings');
  }
  if (globs.length > PERSONAL_RULE_MAX_GLOBS) {
    throw new UserRuleValidationError(`at most ${PERSONAL_RULE_MAX_GLOBS} globs`);
  }
  return [...new Set(globs)];
}

function normalizeBody(value: unknown): string {
  if (typeof value !== 'string') throw new UserRuleValidationError('body must be a string');
  if (Buffer.byteLength(value, 'utf8') > PERSONAL_RULE_MAX_BODY_BYTES) {
    throw new UserRuleValidationError(
      `body must be at most ${PERSONAL_RULE_MAX_BODY_BYTES} bytes (${PERSONAL_RULE_MAX_BODY_BYTES / 1024} KB)`,
    );
  }
  return value;
}

function isUniqueViolation(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    String((err as { code?: unknown }).code ?? '').startsWith('SQLITE_CONSTRAINT')
  );
}

function getRow(userId: string, id: string, serverId: string): UserRuleRow | null {
  const row = getOrgsDb()
    .prepare('SELECT * FROM user_rules WHERE id = ? AND user_id = ?')
    .get(id, userId) as UserRuleRow | undefined;
  return row && inServer(row, serverId) ? row : null;
}

/**
 * The user's rules. With a project: that project's rules plus the
 * all-project ones. Without: every rule of the user on this Server.
 */
export function listUserRules(
  userId: string,
  opts: { projectId?: string | null; serverId?: string } = {},
): PersonalRule[] {
  const serverId = opts.serverId ?? getActiveOrgId();
  const db = getOrgsDb();
  let rows: UserRuleRow[];
  if (opts.projectId) {
    rows = db
      .prepare(
        `SELECT * FROM user_rules
          WHERE user_id = ? AND (project_id IS NULL OR project_id = ?)
          ORDER BY project_id IS NULL, name`,
      )
      .all(userId, serverScopedProfileProjectId(serverId, opts.projectId)) as UserRuleRow[];
  } else {
    rows = (
      db
        .prepare('SELECT * FROM user_rules WHERE user_id = ? ORDER BY project_id IS NULL, name')
        .all(userId) as UserRuleRow[]
    ).filter((r) => inServer(r, serverId));
  }
  return rows.map(toRule);
}

export function getUserRule(
  userId: string,
  id: string,
  serverId: string = getActiveOrgId(),
): PersonalRule | null {
  const row = getRow(userId, id, serverId);
  return row ? toRule(row) : null;
}

export function createUserRule(
  userId: string,
  input: UserRuleCreateInput,
  serverId: string = getActiveOrgId(),
): PersonalRule {
  const name = normalizeName(input.name);
  const description = normalizeDescription(input.description);
  const globs = normalizeGlobs(input.globs);
  const body = normalizeBody(input.body);
  const projectId = input.projectId
    ? serverScopedProfileProjectId(serverId, input.projectId)
    : null;
  const id = uuidv4();
  try {
    getOrgsDb()
      .prepare(
        `INSERT INTO user_rules
           (id, user_id, project_id, name, description, globs_json, always_apply, body, enabled)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        userId,
        projectId,
        name,
        description,
        JSON.stringify(globs),
        input.alwaysApply ? 1 : 0,
        body,
        input.enabled === false ? 0 : 1,
      );
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new UserRuleConflictError(`You already have a rule named "${name}" in this scope`);
    }
    throw err;
  }
  return getUserRule(userId, id, serverId)!;
}

/** Null when the rule does not exist or belongs to someone else. */
export function updateUserRule(
  userId: string,
  id: string,
  patch: UserRuleUpdateInput,
  serverId: string = getActiveOrgId(),
): PersonalRule | null {
  const row = getRow(userId, id, serverId);
  if (!row) return null;
  const sets: string[] = [];
  const args: unknown[] = [];
  if (patch.name !== undefined) {
    sets.push('name = ?');
    args.push(normalizeName(patch.name));
  }
  if (patch.description !== undefined) {
    sets.push('description = ?');
    args.push(normalizeDescription(patch.description));
  }
  if (patch.globs !== undefined) {
    sets.push('globs_json = ?');
    args.push(JSON.stringify(normalizeGlobs(patch.globs)));
  }
  if (patch.alwaysApply !== undefined) {
    sets.push('always_apply = ?');
    args.push(patch.alwaysApply ? 1 : 0);
  }
  if (patch.body !== undefined) {
    sets.push('body = ?');
    args.push(normalizeBody(patch.body));
  }
  if (patch.enabled !== undefined) {
    sets.push('enabled = ?');
    args.push(patch.enabled ? 1 : 0);
  }
  if (sets.length) {
    try {
      getOrgsDb()
        .prepare(
          `UPDATE user_rules SET ${sets.join(', ')}, updated_at = datetime('now')
            WHERE id = ? AND user_id = ?`,
        )
        .run(...args, id, userId);
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new UserRuleConflictError('You already have a rule with that name in this scope');
      }
      throw err;
    }
  }
  return getUserRule(userId, id, serverId);
}

/** False when the rule does not exist or belongs to someone else. */
export function deleteUserRule(
  userId: string,
  id: string,
  serverId: string = getActiveOrgId(),
): boolean {
  if (!getRow(userId, id, serverId)) return false;
  return (
    getOrgsDb().prepare('DELETE FROM user_rules WHERE id = ? AND user_id = ?').run(id, userId)
      .changes > 0
  );
}

/**
 * The enabled personal rules for a session the user owns in `projectId`, in
 * the committed-rule shape with source `personal`. When a project rule and an
 * all-project rule share a name, the project rule wins.
 */
export function listPersonalRulesForSession(
  userId: string,
  projectId: string,
  serverId: string = getActiveOrgId(),
): ProjectRule[] {
  const byName = new Map<string, PersonalRule>();
  // Project rules sort first, so the first rule seen for a name is the one kept.
  for (const rule of listUserRules(userId, { projectId, serverId })) {
    if (rule.enabled && !byName.has(rule.name)) byName.set(rule.name, rule);
  }
  return [...byName.values()].map((r) => ({
    name: `${PERSONAL_RULE_PREFIX}${r.name}`,
    source: 'personal',
    path: '',
    description: r.description,
    globs: r.globs,
    alwaysApply: r.alwaysApply,
    mode: r.mode,
    bytes: Buffer.byteLength(r.body, 'utf8'),
    parseError: null,
    body: r.body,
  }));
}
