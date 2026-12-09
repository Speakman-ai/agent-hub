/**
 * Decides which project and personal rules reach a turn, and renders them as
 * prompt sections. Pure: loading rules, reading the git diff and finding paths
 * in text live in `session-rules.ts`.
 *
 * Modes (see `ProjectRuleMode`): `always` rules are inlined every turn; `auto`
 * rules are inlined when a glob matches a file in play and otherwise listed in
 * the index; `agent` rules are listed in the index; `manual` rules appear only
 * when the user names them with `@name`, which also inlines a rule of any
 * other mode.
 *
 * A rule an engine already loads natively from the checkout is skipped
 * entirely, so the model never sees it twice.
 */
import path from 'path';
import {
  ALWAYS_RULES_WARN_BYTES,
  type ProjectRule,
  type ProjectRuleSource,
} from '../shared/utils/projectRules.js';

export { ALWAYS_RULES_WARN_BYTES };

/**
 * Rule sources each engine reads from the checkout on its own. Engines not
 * listed (gemini-cli, grok-cli, muse-code, anything new) load none of them as
 * far as we can confirm, so every rule is injected for them.
 */
export const ENGINE_NATIVE_RULE_SOURCES: Readonly<Record<string, readonly ProjectRuleSource[]>> = {
  'claude-code': ['claude-md', 'claude'],
  'cursor-agent': ['cursor', 'agents-md'],
  'codex-cli': ['agents-md'],
};

export function engineLoadsRuleSource(engine: string, source: ProjectRuleSource): boolean {
  return ENGINE_NATIVE_RULE_SOURCES[engine]?.includes(source) ?? false;
}

/**
 * `listed`: a rule that would be indexed, inlined because the prompt goes
 * where rules cannot be loaded on demand (see `onDemand`).
 */
export type InlineRuleReason = 'always' | 'manual' | 'listed' | `glob:${string}`;

export interface InlineRule {
  rule: ProjectRule;
  reason: InlineRuleReason;
}

export interface RulesIndexEntry {
  name: string;
  source: ProjectRuleSource;
  /** Repo-relative file of a committed rule; '' for a personal rule. */
  path: string;
  description: string | null;
  globs: string[];
}

export interface ResolveSessionRulesInput {
  projectRules: readonly ProjectRule[];
  /** The session owner's rules only; never another user's. */
  personalRules: readonly ProjectRule[];
  engine: string;
  /** Repo-relative paths changed in the session worktree vs its base. */
  changedFiles?: readonly string[];
  /** Repo-relative paths named in the user's message. */
  messagePaths?: readonly string[];
  /** Repo-relative paths named in the linked card's description. */
  cardPaths?: readonly string[];
  /** Rule names the user typed as `@name`. */
  manualNames?: readonly string[];
  /**
   * False when the prompt runs where the `rule` action cannot load a rule
   * (a desktop runner without the owner's rules, or an older app): personal
   * rules that would be indexed are inlined instead, since nothing else can
   * reach them. Committed ones stay indexed; their file is in the checkout.
   */
  onDemand?: boolean;
}

export interface ResolvedSessionRules {
  inline: InlineRule[];
  index: RulesIndexEntry[];
  /** Names of project rules left out because the engine loads them itself. */
  nativeSkipped: string[];
  /** UTF-8 bytes of inlined always-on rules. */
  alwaysBytes: number;
  warnings: string[];
}

export function normalizeRepoPath(p: string): string {
  return p
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '');
}

/**
 * Cursor-style glob test: a glob with no `/` matches the file name in any
 * directory (`*.ts`), otherwise it matches the whole repo-relative path.
 */
export function ruleGlobMatches(glob: string, file: string): boolean {
  const pattern = normalizeRepoPath(glob);
  const rel = normalizeRepoPath(file);
  if (!pattern || !rel) return false;
  try {
    if (path.posix.matchesGlob(rel, pattern)) return true;
    if (!pattern.includes('/')) return path.posix.matchesGlob(path.posix.basename(rel), pattern);
  } catch {
    return false;
  }
  return false;
}

function firstGlobMatch(rule: ProjectRule, files: readonly string[]): string | null {
  for (const file of files) {
    if (rule.globs.some((g) => ruleGlobMatches(g, file))) return normalizeRepoPath(file);
  }
  return null;
}

export function resolveSessionRules(input: ResolveSessionRulesInput): ResolvedSessionRules {
  const files: string[] = [];
  const seenFiles = new Set<string>();
  for (const list of [input.changedFiles, input.messagePaths, input.cardPaths]) {
    for (const raw of list ?? []) {
      const p = normalizeRepoPath(raw);
      if (p && !seenFiles.has(p)) {
        seenFiles.add(p);
        files.push(p);
      }
    }
  }
  const manual = new Set((input.manualNames ?? []).map((n) => n.trim()).filter(Boolean));

  const inline: InlineRule[] = [];
  const index: RulesIndexEntry[] = [];
  const nativeSkipped: string[] = [];
  let alwaysBytes = 0;

  const consider = (rule: ProjectRule): void => {
    if (rule.source !== 'personal' && engineLoadsRuleSource(input.engine, rule.source)) {
      // The engine loads always-on native rules itself, but a manual, glob or
      // description rule only on its own triggers, which a CLI turn may never
      // hit; one the user picked with @ is inlined so the pick always works.
      if (manual.has(rule.name) && rule.mode !== 'always') {
        inline.push({ rule, reason: 'manual' });
        return;
      }
      nativeSkipped.push(rule.name);
      return;
    }
    if (rule.mode === 'always') {
      inline.push({ rule, reason: 'always' });
      alwaysBytes += rule.bytes;
      return;
    }
    if (rule.mode === 'auto') {
      const hit = firstGlobMatch(rule, files);
      if (hit) {
        inline.push({ rule, reason: `glob:${hit}` });
        return;
      }
    }
    if (manual.has(rule.name)) {
      inline.push({ rule, reason: 'manual' });
      return;
    }
    if (rule.mode === 'auto' || rule.mode === 'agent') {
      if (input.onDemand === false && rule.source === 'personal') {
        inline.push({ rule, reason: 'listed' });
        return;
      }
      index.push({
        name: rule.name,
        source: rule.source,
        path: rule.path,
        description: rule.description,
        globs: rule.globs,
      });
    }
  };

  for (const rule of input.projectRules) {
    if (rule.source !== 'personal') consider(rule);
  }
  for (const rule of input.personalRules) {
    if (rule.source === 'personal') consider(rule);
  }

  const warnings: string[] = [];
  if (alwaysBytes > ALWAYS_RULES_WARN_BYTES) {
    const kb = (n: number) => `${Math.round((n / 1024) * 10) / 10} KB`;
    warnings.push(
      `Always-on rules total ${kb(alwaysBytes)}, over the ${kb(ALWAYS_RULES_WARN_BYTES)} budget; every turn pays for them. Give some rules globs or a description so they load only when relevant.`,
    );
  }
  return { inline, index, nativeSkipped, alwaysBytes, warnings };
}

function describeReason(reason: InlineRuleReason): string {
  if (reason === 'always') return 'always applies';
  if (reason === 'manual') return 'requested with @';
  if (reason === 'listed') return 'load it when its description or files fit the task';
  return `matches \`${reason.slice('glob:'.length)}\``;
}

function formatInline(entries: InlineRule[]): string {
  return entries
    .map(({ rule, reason }) => {
      const where = rule.path ? ` (\`${rule.path}\`)` : '';
      return `### ${rule.name}${where}, ${describeReason(reason)}\n${rule.body.trim()}`;
    })
    .join('\n\n');
}

/**
 * Renders resolved rules as prompt sections, in order: `Project rules`,
 * `Personal rules`, `Rules index`. Empty sections are left out; returns ''
 * when nothing applies.
 */
export function formatSessionRules(
  resolved: ResolvedSessionRules,
  opts: { onDemand?: boolean } = {},
): string {
  const onDemand = opts.onDemand !== false;
  const project = resolved.inline.filter((r) => r.rule.source !== 'personal');
  const personal = resolved.inline.filter((r) => r.rule.source === 'personal');
  let out = '';
  if (project.length > 0) {
    out += `\n\n## Project rules\nRules committed to this repository that apply to this turn.\n\n${formatInline(project)}`;
  }
  if (personal.length > 0) {
    out += `\n\n## Personal rules\nThe session owner's own rules. They take precedence over project rules on style and workflow, but never over the Agent Hub shipping contract, the git guard or the guardrail checks.\n\n${formatInline(personal)}`;
  }
  if (resolved.index.length > 0) {
    const lines = resolved.index.map((e) => {
      const desc = e.description ? `: ${e.description}` : '';
      const globs = e.globs.length ? ` (files: ${e.globs.map((g) => `\`${g}\``).join(', ')})` : '';
      const file = !onDemand && e.path ? `, file \`${e.path}\`` : '';
      return `- **${e.name}**${desc}${globs}${file}`;
    });
    const how = onDemand
      ? 'Load a rule with a `{"tool":"rule","name":"<name>"}` ReAct action'
      : "Read a rule's file";
    out += `\n\n## Rules index\nRules not loaded this turn. ${how} before editing files its globs match, or when its description fits the task.\n\n${lines.join('\n')}`;
  }
  return out;
}

// ── Prompt placeholder and markers ──────────────────────────────────────

/**
 * Stands in for the rule sections in a prompt built before the turn's
 * checkout is known; `fillSessionRulesPlaceholder` swaps in the real text.
 */
export const SESSION_RULES_PLACEHOLDER = '\n\n<!-- agent-hub:session-rules -->';

/**
 * Bracket the rule sections in every prompt the resolver filled, so whoever
 * delivers a prompt (this server, or a desktop runner handed its Hub's
 * prompt) can read back exactly which rules it carried.
 */
export const RULES_START_MARKER = '<!-- agent-hub:rules -->';
export const RULES_END_MARKER = '<!-- /agent-hub:rules -->';

export function fillSessionRulesPlaceholder(prompt: string, rulesPrompt: string): string {
  const block = rulesPrompt.trim()
    ? `\n\n${RULES_START_MARKER}${rulesPrompt}\n\n${RULES_END_MARKER}`
    : `\n\n${RULES_START_MARKER}${RULES_END_MARKER}`;
  return prompt.split(SESSION_RULES_PLACEHOLDER).join(block);
}

/**
 * The rule sections a prompt carries, as `formatSessionRules` produced them
 * ('' when none applied), or null for a prompt built without the resolver
 * (an older Hub, an organization workspace), whose rules cannot be tracked.
 */
export function extractRulesSections(prompt: string): string | null {
  const start = prompt.indexOf(RULES_START_MARKER);
  if (start < 0) return null;
  const end = prompt.lastIndexOf(RULES_END_MARKER);
  if (end < start) return null;
  const inner = prompt.slice(start + RULES_START_MARKER.length, end);
  return inner.trim() ? inner.replace(/\n\n$/, '') : '';
}
