/**
 * Finds the sentence in which a person tells an agent a rule: "Never use moment
 * here", "We use pnpm, not npm". A pattern pass on the message as it is handled,
 * without a model. Only that sentence is kept, redacted; learning-triggers.ts
 * proposes a check once a similar one comes a second time.
 *
 * What people wrote is kept for 30 days, and no longer than the project has the
 * reflector on. `sweepChatRules` sees to that for every project of every
 * organization, whatever their settings, as a Hub job of its own. Text made from it,
 * such as the answer of a model that ran meanwhile, goes through `storeTextFrom`.
 */
import { getDb } from './db.js';
import { buildRedactionConfig, redactText } from './logs/log-redaction.js';
import { openOrgDatabases } from './org-databases.js';
import { runInOrg } from './org-context.js';
import { findOrgProject } from './org-work.js';
import { resolveReflectorSettings } from './reflector.js';
import type { Project } from './types.js';
import type {
  CheckProposalEvidence,
  CheckProposalTrigger,
} from '../shared/utils/checkProposals.js';

export const CHAT_RULE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const CHAT_RULE_RETENTION_CRON = '*/20 * * * *';
/** Stands in a proposal's evidence for a sentence that was deleted. */
export const FORGOTTEN_QUOTE = 'This quote is no longer kept.';

/** A longer message is a brief or a paste, not a correction. */
export const MAX_CORRECTION_MESSAGE_CHARS = 1500;
const MAX_SENTENCE_CHARS = 300;
/** Shared words, of all words of both, for two rule sentences to be the same rule. */
export const SAME_RULE_SIMILARITY = 0.6;

const LEAD =
  '(?:(?:please|again|no|ok|okay|and|but|so|also|hey|as i said|i told you|i said|remember|from now on|going forward)[,:.!]?\\s+)*';
const WHO = '(?:(?:you|we|agents?)\\s+(?:(?:must|should|have to|need to)\\s+)?)?';

const RULE_PATTERNS = [
  `^${LEAD}${WHO}(?:always|never)\\s+\\w`,
  `^${LEAD}(?:(?:do not|don't|dont)\\s+\\w|stop\\s+\\w+ing\\b)`,
  `^${LEAD}(?:you|we|agents?)\\s+(?:must|should|may)\\s*(?:not|n't)\\s+\\w`,
  `^${LEAD}(?:you|we)\\s+(?:must|have to)\\s+\\w`,
  `^${LEAD}(?:i told you|i asked you)\\s+(?:not\\s+)?to\\s+\\w`,
  `^${LEAD}you keep\\s+\\w+ing\\b`,
  `^${LEAD}(?:we\\s+)?use\\s+\\S.*?(?:,?\\s+not|\\s+instead of|\\s+rather than)\\s+\\w`,
  `^${LEAD}(?:we\\s+)?prefer\\s+\\S.*?\\s+(?:over|instead of)\\s+\\w`,
].map((source) => new RegExp(source, 'i'));

/** The person wants it kept as a rule, so once is enough. */
const ASKS_FOR_RULE =
  /\b(?:(?:make|turn)\s+(?:this|that|it)\s+(?:into\s+)?an?\s+(?:rule|check|lint rule)|(?:add|write|create)\s+an?\s+(?:rule|lint rule|check)\b|(?:this|that)\s+(?:is|should be)\s+a\s+rule)\b/i;

const redaction = buildRedactionConfig();

export interface ChatRule {
  sentence: string;
  asksForRule: boolean;
}

/** The first rule-like sentence of a message, or null. */
export function findChatRule(message: string): ChatRule | null {
  const text = message
    .replace(/```[\s\S]*?(?:```|$)/g, '\n')
    .replace(/<agenthub:[\s\S]*?<\/agenthub:[^>]*>/gi, '\n')
    .replace(/^\s*>.*$/gm, '')
    .replace(/[‘’]/g, "'")
    .trim();
  if (!text || text.length > MAX_CORRECTION_MESSAGE_CHARS) return null;
  const sentences = text
    .split(/\n+|(?<=[.!?;])\s+/)
    .map((s) => s.replace(/^[\s\-*•]+/, '').trim())
    // "Add a rule: never do X" and "make it a rule that we never do X".
    .map((s) =>
      ASKS_FOR_RULE.test(s)
        ? s.replace(/^.*?\b(?:rule|check)\b[^:]*?(?::|\bthat\b|\bto\b)\s*/i, '')
        : s,
    )
    .filter((s) => s && !s.endsWith('?'));
  const found = sentences.find((s) => RULE_PATTERNS.some((p) => p.test(s)));
  if (!found) return null;
  // Secrets out before cutting, so that none is cut into something unrecognisable.
  const sentence = redactText(found, redaction).value.slice(0, MAX_SENTENCE_CHARS).trim();
  return { sentence, asksForRule: ASKS_FOR_RULE.test(text) };
}

const NOISE = new Set(
  (
    'a an the to of in on at for with and or but so is are be it this that these those you we i me my ' +
    'our your please again no ok okay also hey as said told asked remember from now going forward must ' +
    'should have need do can may agent when if there here just ever use using uses prefer than'
  ).split(' '),
);
const NEGATION = new Set(['not', 'never', 'stop', 'dont', 'instead', 'rather', 'over']);

const stem = (word: string): string =>
  word.length > 3 ? word.replace(/(?:ing|ed|es|e|s)$/, '').replace(/(.)\1$/, '$1') : word;

/**
 * The words of a rule without filler, sorted, each marked with whether the rule
 * asks for it or against it: "never use X" and "always use X" share nothing, and
 * "use A, not B" is the same as "don't use B, use A".
 */
export function normalizeRule(sentence: string): string {
  let sign = '+';
  const words = new Set<string>();
  const text = sentence
    .toLowerCase()
    .replace(/n't\b|\byou keep\b/g, ' not ')
    // In "don't use B, use A" the second half is what to do.
    .replace(/[,;.]\s*use\b/g, ' always ');
  for (const part of text.split(/[\s,;:]+/)) {
    const word = part.replace(/^[^\p{L}\p{N}@/_-]+|[^\p{L}\p{N}_/-]+$/gu, '');
    if (NEGATION.has(word)) sign = '-';
    else if (word === 'always') sign = '+';
    else if (word && !NOISE.has(word)) words.add(sign + stem(word));
  }
  return [...words].sort().join(' ');
}

export function isSameRule(a: string, b: string): boolean {
  if (a === b) return true;
  const wordsA = new Set(a.split(' '));
  const wordsB = new Set(b.split(' '));
  const shared = [...wordsA].filter((w) => wordsB.has(w)).length;
  return shared / (wordsA.size + wordsB.size - shared) >= SAME_RULE_SIMILARITY;
}

/**
 * Keep the rule a person stated in a message. The caller knows that a person typed
 * it. Only for projects with the reflector on, and never throws: the turn goes on.
 */
export function noteChatRule(
  project: Pick<Project, 'id' | 'reflector'>,
  message: { id: string; sessionId: string; content: string },
  now = Date.now(),
): void {
  try {
    if (!resolveReflectorSettings(project).enabled) return;
    const rule = findChatRule(message.content);
    if (!rule || !normalizeRule(rule.sentence)) return;
    getDb()
      .prepare(
        `INSERT INTO chat_rules (message_id, project_id, session_id, sentence, asks_for_rule, created_at)
         VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (message_id) DO NOTHING`,
      )
      .run(message.id, project.id, message.sessionId, rule.sentence, +rule.asksForRule, now);
  } catch (err) {
    console.error(`[learning] a rule in message=${message.id} was not kept:`, err);
  }
}

/** What a text was made from: occurrences of one kind in one project. */
export interface TextSource {
  projectId: string;
  trigger: CheckProposalTrigger;
  evidence: readonly CheckProposalEvidence[];
}

/** Finds the record an occurrence was read from. Only what people wrote in chat expires. */
const SOURCE_EXISTS: Record<
  CheckProposalTrigger,
  (e: CheckProposalEvidence, projectId: string, now: number) => unknown
> = {
  chat_correction: (e, projectId, now) =>
    getDb()
      .prepare(
        `SELECT 1 FROM chat_rules r JOIN sessions s ON s.id = r.session_id
          WHERE r.message_id = ? AND r.project_id = ? AND r.created_at >= ? AND s.deleted_at IS NULL`,
      )
      .get(e.ref.replace('chat:', ''), projectId, now - CHAT_RULE_RETENTION_MS),
  qa_failure: (e, projectId) =>
    getDb()
      .prepare('SELECT 1 FROM finalize_qa_rounds WHERE run_id = ? AND project_id = ?')
      .get(e.runId, projectId),
  review_category: (e, projectId) =>
    getDb()
      .prepare('SELECT 1 FROM finalize_review_findings WHERE run_id = ? AND project_id = ?')
      .get(e.runId, projectId),
  escaped_defect: (e, projectId) =>
    getDb()
      .prepare('SELECT 1 FROM escaped_defects WHERE id = ? AND project_id = ?')
      .get(e.ref.replace('defect:', ''), projectId),
  tool_error: (e, projectId) =>
    getDb()
      .prepare(
        `SELECT 1 FROM tool_errors t JOIN sessions s ON s.id = t.session_id
          WHERE t.session_id = ? AND t.project_id = ? AND t.observed_at = ? AND s.deleted_at IS NULL`,
      )
      .get(e.sessionId, projectId, e.at),
};

/**
 * Runs `write` if text made from these sources may be stored now: the project is still
 * there with the reflector on, and so is every source, inside its retention. Any of that
 * can change while a model runs, and change back. Checked and written in one transaction,
 * so that no cleanup comes between. Returns whether it wrote.
 *
 * Everything that stores such text goes through here.
 */
export function storeTextFrom(
  { projectId, trigger, evidence }: TextSource,
  now: number,
  write: (project: Project) => void,
): boolean {
  return getDb()
    .transaction(() => {
      const project = findOrgProject(projectId);
      if (!project || !resolveReflectorSettings(project).enabled) return false;
      if (!evidence.every((e) => SOURCE_EXISTS[trigger](e, projectId, now))) return false;
      write(project);
      return true;
    })
    .immediate();
}

/**
 * Delete the sentences of a project said before `before`, or all of them: the stored
 * ones, the quotes in its proposals, and the rule words and details on past attempts,
 * whose rows still count toward the day's limit. A proposal keeps what the model wrote and the
 * words that identify its rule, without which a dismissed one would come back.
 */
export function forgetChatRules(projectId: string, before = Number.MAX_SAFE_INTEGER): void {
  const db = getDb();
  db.transaction(() => {
    db.prepare('DELETE FROM chat_rules WHERE project_id = ? AND created_at < ?').run(
      projectId,
      before,
    );
    db.prepare(
      `UPDATE check_proposal_runs SET root_cause = '', detail = NULL
        WHERE project_id = ? AND trigger_kind = 'chat_correction'
          AND (root_cause != '' OR detail IS NOT NULL)
          -- Without its rule words it was cleared before, so nothing else may be left.
          AND (evidence_at < ? OR root_cause = '')`,
    ).run(projectId, before);
    const proposals = db
      .prepare(
        `SELECT id, evidence FROM correction_checks
          WHERE project_id = ? AND source_type = 'proposal' AND trigger_kind = 'chat_correction'`,
      )
      .all(projectId) as Array<{ id: string; evidence: string }>;
    for (const { id, evidence } of proposals) {
      const quotes = JSON.parse(evidence) as CheckProposalEvidence[];
      const old = quotes.filter((q) => q.at < before && q.text !== FORGOTTEN_QUOTE);
      if (old.length === 0) continue;
      for (const quote of old) quote.text = FORGOTTEN_QUOTE;
      db.prepare('UPDATE correction_checks SET evidence = ? WHERE id = ?').run(
        JSON.stringify(quotes),
        id,
      );
    }
  })();
}

/** Applies the retention to the organization the caller is in. */
function sweepOrg(now: number): void {
  const db = getDb();
  // A deleted session takes its rows along, but an archived one can stay for good.
  db.prepare(
    'DELETE FROM chat_rules WHERE session_id IN (SELECT id FROM sessions WHERE deleted_at IS NOT NULL)',
  ).run();
  // From the rows, not the project list: a project missing there is covered too.
  const projectIds = db
    .prepare(
      `SELECT project_id FROM chat_rules
       UNION SELECT project_id FROM check_proposal_runs WHERE trigger_kind = 'chat_correction'
       UNION SELECT project_id FROM correction_checks
              WHERE source_type = 'proposal' AND trigger_kind = 'chat_correction'`,
    )
    .pluck()
    .all() as string[];
  for (const id of projectIds) forgetChatRules(id, now - CHAT_RULE_RETENTION_MS);
  for (const id of projectIds) {
    const project = findOrgProject(id);
    if (project && !resolveReflectorSettings(project).enabled) forgetChatRules(id);
  }
}

/** The Hub job. One organization that fails does not keep the others from their turn. */
export function sweepChatRules(now = Date.now()): void {
  for (const { orgId, handle } of openOrgDatabases()) {
    if (!handle) continue;
    try {
      runInOrg({ orgId, handle }, () => sweepOrg(now));
    } catch (err) {
      console.error(`[learning] old chat rules of org ${orgId} were not deleted:`, err);
    }
  }
}
