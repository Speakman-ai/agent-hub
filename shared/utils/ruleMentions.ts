/**
 * `@rule` suggestions in the session composer, shared by web and mobile.
 *
 * A picked rule is sent as the ref token `@[name](rule:<id>)`, where the id
 * is the name percent-encoded (`encodeRuleRefId`), so any file name works;
 * the server's
 * rules resolver reads it (and a typed plain `@name`) and inlines that rule
 * for the turn. Names follow `projectRules.ts`: committed rules by their
 * path-derived name, personal rules as `personal:<name>`.
 */
import type { HubChatRefSuggestion } from './hubChatRefs';
import {
  decodeRuleRefId,
  encodeRuleRefId,
  formatHubChatRefToken,
  hubChatRefDisplay,
  parseHubChatRefTokens,
  type MarkdownLocator,
} from './hubChatRefTokens';
import { PERSONAL_RULE_PREFIX, type PersonalRule, type ProjectRuleSummary } from './projectRules';

export interface RuleMentionOption {
  /** The name the resolver knows the rule by (`style/react`, `personal:terse`). */
  name: string;
  description: string | null;
  personal: boolean;
}

/** Most suggestions shown for one query. */
export const RULE_MENTION_LIMIT = 8;

/**
 * The rules a user can attach with `@`. Always-on rules ride every turn
 * already, so they are left out, as are disabled personal rules.
 */
export function ruleMentionOptions(
  committed: readonly ProjectRuleSummary[],
  personal: readonly PersonalRule[],
): RuleMentionOption[] {
  const out: RuleMentionOption[] = [];
  const seen = new Set<string>();
  const add = (o: RuleMentionOption) => {
    // A name too long to be a token could be listed but never picked.
    if (seen.has(o.name) || !ruleMention(o.name)) return;
    seen.add(o.name);
    out.push(o);
  };
  for (const r of committed) {
    if (r.alwaysApply) continue;
    add({ name: r.name, description: r.description, personal: false });
  }
  for (const r of personal) {
    if (!r.enabled || r.alwaysApply) continue;
    add({
      name: `${PERSONAL_RULE_PREFIX}${r.name}`,
      description: r.description,
      personal: true,
    });
  }
  return out;
}

/**
 * How well `query` matches a rule, lower is better, or null for no match:
 * name prefix, then a name segment prefix (after `/` or `:`), then anywhere
 * in the name, then in the description.
 */
function rank(o: RuleMentionOption, q: string): number | null {
  if (!q) return 0;
  const name = o.name.toLowerCase();
  if (name.startsWith(q)) return 0;
  if (name.split(/[/:]/).some((part) => part.startsWith(q))) return 1;
  if (name.includes(q)) return 2;
  if ((o.description ?? '').toLowerCase().includes(q)) return 3;
  return null;
}

/** The rules matching the text typed after `@`, best first. */
export function filterRuleMentions(
  options: readonly RuleMentionOption[],
  query: string,
  limit = RULE_MENTION_LIMIT,
): RuleMentionOption[] {
  const q = query.trim().toLowerCase();
  return options
    .map((o) => ({ o, r: rank(o, q) }))
    .filter((x): x is { o: RuleMentionOption; r: number } => x.r !== null)
    .sort((a, b) => a.r - b.r || a.o.name.localeCompare(b.o.name))
    .slice(0, limit)
    .map((x) => x.o);
}

/** The composer mention for a picked rule, or null when its name cannot be a token. */
export function ruleMention(name: string): { display: string; token: string } | null {
  const token = formatHubChatRefToken(name, 'rule', encodeRuleRefId(name));
  return token ? { display: hubChatRefDisplay('rule', name), token } : null;
}

/** Matching rules in the shape the mention popups list. */
export function ruleMentionSuggestions(
  options: readonly RuleMentionOption[],
  query: string,
  projectId: string | null,
): HubChatRefSuggestion[] {
  return filterRuleMentions(options, query).map((o) => ({
    kind: 'rule',
    targetId: encodeRuleRefId(o.name),
    label: o.name,
    detail: o.description,
    projectId,
  }));
}

export interface RuleMentionSources {
  /** `GET /api/projects/:projectId/rules`, read from the session worktree when `sessionId` is set. */
  committed: (
    projectId: string,
    sessionId: string | null,
  ) => Promise<{
    rules: ProjectRuleSummary[];
  }>;
  /** `GET /api/me/rules?projectId=`: the caller's rules for the project and for all projects. */
  personal: (projectId: string) => Promise<{ rules: PersonalRule[] }>;
}

/** How long a loaded list is reused before the next `@` reads it again. */
export const RULE_MENTION_CACHE_MS = 15_000;

/**
 * Loads and caches the rule options per project and session, so opening the
 * `@` picker does not refetch on every keystroke. A failed list reads as
 * empty (the other one still loads) and is retried on the next call.
 */
export function createRuleMentionLoader(
  sources: RuleMentionSources,
  now: () => number = () => Date.now(),
): (projectId: string, sessionId: string | null) => Promise<RuleMentionOption[]> {
  const cache = new Map<
    string,
    { at: number; ok: boolean; options: Promise<RuleMentionOption[]> }
  >();
  return (projectId, sessionId) => {
    const key = `${projectId}\n${sessionId ?? ''}`;
    const hit = cache.get(key);
    if (hit && hit.ok && now() - hit.at < RULE_MENTION_CACHE_MS) return hit.options;
    const entry = { at: now(), ok: true, options: Promise.resolve<RuleMentionOption[]>([]) };
    const settle = <T>(load: () => Promise<{ rules: T[] }>) =>
      Promise.resolve()
        .then(load)
        .then(
          (res) => (Array.isArray(res?.rules) ? res.rules : []),
          () => {
            entry.ok = false;
            return [] as T[];
          },
        );
    entry.options = Promise.all([
      settle(() => sources.committed(projectId, sessionId)),
      settle(() => sources.personal(projectId)),
    ]).then(([committed, personal]) => ruleMentionOptions(committed, personal));
    cache.set(key, entry);
    return entry.options;
  };
}

/**
 * The rules a message attaches, in order: the targets of its live `rule:`
 * tokens. Sent as the chat frame's `manualRules` beside the text.
 */
export function manualRulesInMessage(content: string, locate: MarkdownLocator): string[] {
  if (!content.includes('(rule:')) return [];
  const out: string[] = [];
  for (const t of parseHubChatRefTokens(content, locate)) {
    if (t.kind !== 'rule') continue;
    const name = decodeRuleRefId(t.targetId);
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

/** The chat frame's `manualRules` for a message, or nothing when it picks no rule. */
export function manualRulesField(
  content: unknown,
  locate: MarkdownLocator,
): { manualRules?: string[] } {
  if (typeof content !== 'string') return {};
  const rules = manualRulesInMessage(content, locate);
  return rules.length > 0 ? { manualRules: rules } : {};
}
