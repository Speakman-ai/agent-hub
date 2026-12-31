/**
 * Finds the sentence in which a person tells an agent a rule: "Never use moment
 * here", "We use pnpm, not npm". A pattern pass on the message as it is handled,
 * without a model. Only that sentence is kept, redacted; learning-triggers.ts
 * proposes a check once a similar one comes a second time.
 */
import { getDb } from './db.js';
import { buildRedactionConfig, redactText } from './logs/log-redaction.js';
import { resolveReflectorSettings } from './reflector.js';
import type { Project } from './types.js';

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
