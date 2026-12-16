/**
 * Field validation shared by personal rules (`user-rules.ts`) and committed
 * rules written through the API (`project-rules-write.ts`), so a name or glob
 * list accepted by one is accepted by the other.
 */
import { splitGlobList } from './project-rules.js';

export const RULE_NAME_MAX = 100;
export const RULE_DESCRIPTION_MAX = 1000;
export const RULE_MAX_GLOBS = 50;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;

export class RuleValidationError extends Error {}

export function normalizeRuleName(name: unknown): string {
  if (typeof name !== 'string') throw new RuleValidationError('name is required');
  const n = name.trim();
  if (!n || n.length > RULE_NAME_MAX || !NAME_RE.test(n)) {
    throw new RuleValidationError(
      `name must be 1-${RULE_NAME_MAX} characters of letters, digits, ".", "_", "-", with "/" between parts`,
    );
  }
  return n;
}

export function normalizeRuleDescription(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new RuleValidationError('description must be a string');
  const d = value.trim();
  if (d.length > RULE_DESCRIPTION_MAX) {
    throw new RuleValidationError(`description must be at most ${RULE_DESCRIPTION_MAX} characters`);
  }
  return d || null;
}

/** A glob list, or one string of comma-separated globs as Cursor writes them. */
export function normalizeRuleGlobs(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  let globs: string[];
  if (typeof value === 'string') globs = splitGlobList(value);
  else if (Array.isArray(value) && value.every((g) => typeof g === 'string')) {
    globs = value.map((g) => g.trim()).filter(Boolean);
  } else {
    throw new RuleValidationError('globs must be a string or a list of strings');
  }
  if (globs.length > RULE_MAX_GLOBS) {
    throw new RuleValidationError(`at most ${RULE_MAX_GLOBS} globs`);
  }
  return [...new Set(globs)];
}

/** A rule body of at most `maxBytes` UTF-8 bytes. */
export function normalizeRuleBody(value: unknown, maxBytes: number): string {
  if (typeof value !== 'string') throw new RuleValidationError('body must be a string');
  if (Buffer.byteLength(value, 'utf8') > maxBytes) {
    throw new RuleValidationError(
      `body must be at most ${maxBytes} bytes (${Math.floor(maxBytes / 1024)} KB)`,
    );
  }
  return value;
}
