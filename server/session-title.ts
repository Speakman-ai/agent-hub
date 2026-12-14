/**
 * Derive a concise session name from user messages.
 *
 * Three layers:
 *  1. `deriveHeuristicTitle(content)` — pure, synchronous. Strips conversational
 *     filler, picks the first sentence, truncates at a word boundary, caps at
 *     60 chars. Always returns a non-empty string.
 *  2. `generateLlmTitle(opts)` — optional, async. Calls a fast model (Anthropic
 *     Haiku or OpenAI gpt-4o-mini) to produce a 4–8 word title. Returns `null`
 *     on any failure (missing key, network error, malformed response). The
 *     caller is expected to fall back to the heuristic value.
 *  3. `scheduleTitleUpgrade(opts)` — orchestrator. Glues 2 onto a session-name
 *     store with a TOCTOU guard so a concurrent rename is never clobbered.
 *
 * The heuristic exists so automatic renames happen synchronously and the
 * sidebar updates immediately. The LLM path is a deferred upgrade that fires
 * after an auto-generated heuristic title is written; if it succeeds, the
 * caller broadcasts a second `session-updated`.
 */

import { clipUtf8StringToMaxBytes } from './utf8-clip.js';

const MAX_TITLE_LEN = 60;

/**
 * Default fast model for LLM-backed title generation. Tracks the same Haiku
 * generation as the rest of the codebase (see `config.ts`
 * DEFAULT_ENGINE_VALID_MODELS['claude-code'] and `routes/claude-auth.ts`'s
 * auth ping). Bump in lockstep when those bump.
 */
export const DEFAULT_TITLE_ANTHROPIC_MODEL = 'claude-haiku-5-5';

/**
 * Default fast model for LLM-backed title generation on the OpenAI path.
 */
export const DEFAULT_TITLE_OPENAI_MODEL = 'gpt-4o-mini';

/**
 * Maximum UTF-8 byte length of the user content forwarded to the title model.
 * Plenty for a title prompt; matches typical first-message length even for
 * verbose users.
 */
const MAX_CONTENT_BYTES = 4_000;

/**
 * Maximum UTF-8 byte length of the whole-session transcript forwarded to the
 * title model when titling from session theme (multiple user messages).
 */
const MAX_TRANSCRIPT_BYTES = 6_000;

/**
 * Maximum UTF-8 byte length kept from any single message inside a transcript.
 * Keeps one verbose turn from crowding out the rest of the session.
 */
const MAX_TRANSCRIPT_MESSAGE_BYTES = 1_000;

// Conversational filler patterns. Each is applied repeatedly against the
// start of the string until no further reduction happens.
const FILLER_PATTERNS: RegExp[] = [
  // Greetings.
  /^(?:hey|hi|hello|yo|ok|okay|so|um|uh|well)[,!?.\s:-]+/i,
  // Politeness.
  /^(?:please|pls|kindly)[,!?.\s:-]+/i,
  // "Can you / could you / would you / will you ...".
  /^(?:can|could|would|will)\s+(?:you|we|i|someone)[,?\s:-]+/i,
  // "I want / I need / I'd like / I am trying / I'm trying ...".
  /^(?:i)(?:'m|\s+am)?\s+(?:want|need|would\s+like|trying|hoping|looking|wondering)\s+(?:to|if|whether|how|why)[,?\s:-]+/i,
  /^(?:i)(?:'d)?\s+(?:like|love)\s+(?:to|you\s+to|us\s+to)[,?\s:-]+/i,
  // "Help me ...".
  /^help\s+(?:me|us)[,?\s:-]+/i,
  // "Let's / Let me ...".
  /^let'?s[,?\s:-]+/i,
  /^let\s+me[,?\s:-]+/i,
  // Lead-ins.
  /^(?:now|just|quick(?:ly)?|maybe|perhaps)[,!?.\s:-]+/i,
  // Question lead-ins.
  /^(?:do|does|did)\s+(?:you|we)[,?\s:-]+/i,
];

function stripLeadingFiller(input: string): string {
  let s = input.trim();
  // Strip leading punctuation (quotes, dashes, etc.).
  s = s.replace(/^[\s"'`*_>#\-–—]+/, '');
  let changed = true;
  while (changed) {
    changed = false;
    for (const re of FILLER_PATTERNS) {
      const next = s.replace(re, '');
      if (next.length < s.length) {
        s = next;
        changed = true;
      }
    }
    s = s.replace(/^[\s"'`*_>#\-–—]+/, '');
  }
  return s.trim();
}

// A forwarded message leads with framing chrome — a `--- Forwarded from … ---`
// divider and `[User]:` / `[Assistant]:` role labels — none of which make a
// good title. Match those so we can skip past them to the first real content
// line. Divider = a line that is (mostly) a run of separator glyphs; label = a
// bare role tag on its own line.
const TRANSCRIPT_CHROME_LINE_RE =
  /^(?:[-–—=_*]{3,}.*|\[(?:user|assistant|system|tool)\]\s*:?\s*)$/i;

function stripLeadingTranscriptChrome(input: string): string {
  const lines = input.split(/\r?\n/);
  let i = 0;
  while (i < lines.length) {
    const line = lines[i].trim();
    if (line === '' || TRANSCRIPT_CHROME_LINE_RE.test(line)) {
      i += 1;
      continue;
    }
    break;
  }
  const rest = lines.slice(i).join('\n').trim();
  // If the whole thing was chrome, fall back to the original so we never return
  // empty and the caller's existing empty-handling still applies.
  return rest || input.trim();
}

function firstSentence(input: string): string {
  // Treat newlines as hard breaks so a one-liner intro followed by a code block
  // doesn't pull the code into the title. Note: `.split` with limit 1 returns
  // only the first segment in Node — matches the behaviour we want.
  const firstLine = input.split(/\r?\n/, 1)[0] ?? '';
  // Match up to the first sentence terminator followed by whitespace or EOL.
  // Capture the punctuation separately so we can drop trailing `.` (clutter
  // in a sidebar title) while keeping `?` and `!`.
  // `chat.ts` and `api.test.ts` style identifiers don't trip this because the
  // `.` there isn't followed by whitespace / EOL.
  const m = firstLine.match(/^(.+?)([.!?])(?:\s|$)/);
  if (m) {
    return (m[2] === '.' ? m[1] : m[1] + m[2]).trim();
  }
  return firstLine.trim();
}

function capitalize(input: string): string {
  if (!input) return input;
  // Don't change case if the first token looks like an identifier the user
  // wrote intentionally (camelCase / PascalCase / SCREAMING / contains a `_`
  // or `.`). Otherwise upper-case the first character.
  const firstWord = input.split(/\s+/, 1)[0] ?? '';
  if (/[A-Z]/.test(firstWord) || /[._]/.test(firstWord)) return input;
  return input[0].toUpperCase() + input.slice(1);
}

function truncateAtWordBoundary(input: string, maxLen: number): string {
  if (input.length <= maxLen) return input;
  const slice = input.slice(0, maxLen);
  const lastSpace = slice.lastIndexOf(' ');
  if (lastSpace > Math.floor(maxLen * 0.6)) {
    return slice.slice(0, lastSpace).replace(/[\s,;:.!?-]+$/, '');
  }
  return slice.replace(/[\s,;:.!?-]+$/, '');
}

/**
 * Pick the initial synchronous title for a brand-new session.
 *
 * Precedence (first non-empty wins):
 *   1. `explicitTitle` — e.g. a `UserPromptSubmit` hook's `sessionTitle`.
 *   2. `linkedCardTitle` — the kanban card the session was spawned from.
 *   3. Heuristic derived from `content` via `deriveHeuristicTitle`.
 *
 * The caller persists the returned `title` and, when `usedHeuristic` is true,
 * is expected to schedule an LLM upgrade via `scheduleTitleUpgrade` for a
 * sharper version once any fast model is configured.
 */
export interface InitialSessionTitlePickInput {
  /** Raw first user message. */
  content: string;
  /** Optional explicit hint (e.g. hookSpecificOutput.sessionTitle). */
  explicitTitle?: string | null;
  /** Optional linked kanban card title. */
  linkedCardTitle?: string | null;
}

export interface InitialSessionTitlePick {
  title: string;
  /** Source of the chosen title — for logging/telemetry. */
  source: 'hint' | 'card' | 'heuristic';
  /** True when only the heuristic was applied (LLM upgrade is worthwhile). */
  usedHeuristic: boolean;
}

export function pickInitialSessionTitle(
  input: InitialSessionTitlePickInput,
): InitialSessionTitlePick {
  const explicit = (input.explicitTitle ?? '').trim();
  if (explicit) {
    return { title: explicit, source: 'hint', usedHeuristic: false };
  }
  const card = (input.linkedCardTitle ?? '').trim();
  if (card) {
    return { title: card, source: 'card', usedHeuristic: false };
  }
  return {
    title: deriveHeuristicTitle(input.content),
    source: 'heuristic',
    usedHeuristic: true,
  };
}

/**
 * Only a genuine user turn may drive the automatic session title.
 *
 * A real user turn is one whose text is persisted as a `user` message: either
 * persisted this turn, or replayed from the queue (persisted earlier). Synthetic
 * turns — commit nudge, ship trigger, auto-continuation — send a CLI-only prompt
 * with `skipUserMessagePersist` and must NOT title from it, or their prompt text
 * (e.g. "You left uncommitted changes on '<branch>'…") hijacks the session name
 * and the linked card / PR title derived from it.
 *
 * Background-shell wakes, progress check-ins and session poller runs are
 * persisted like user turns but are written by the Hub, so they must not title
 * the session either.
 */
export function isRealUserTitleTurn(input: {
  fromQueue?: boolean;
  isAutoContinuation?: boolean;
  skipUserMessagePersist?: boolean;
  seedTurn?: boolean;
  backgroundShellWake?: boolean;
}): boolean {
  if (input.seedTurn || input.backgroundShellWake) return false;
  if (input.fromQueue) return true;
  return !input.isAutoContinuation && !input.skipUserMessagePersist;
}

export interface TurnSessionTitlePickInput {
  /** Current persisted session name. */
  currentTitle?: string | null;
  /** `sessions.title_source`; null for legacy rows. */
  currentTitleSource?: string | null;
  /** Raw current user message. */
  content: string;
  /** Previous user messages, oldest first. */
  priorUserMessages?: string[];
  /** Optional explicit hint from the current turn. */
  explicitTitle?: string | null;
  /** Optional linked kanban card title. */
  linkedCardTitle?: string | null;
}

const PLACEHOLDER_SESSION_TITLE_RE =
  /^Session\s+\d{1,2}\/\d{1,2}\/\d{4},\s+\d{1,2}:\d{2}(?::\d{2})?\s*(?:AM|PM)?$/i;

export function isPlaceholderSessionTitle(title: string | null | undefined): boolean {
  return PLACEHOLDER_SESSION_TITLE_RE.test((title ?? '').trim());
}

export function titleSourceForPick(source: InitialSessionTitlePick['source']): string {
  return source === 'heuristic' ? 'auto' : source;
}

export function shouldPersistTurnSessionTitlePick(
  pick: InitialSessionTitlePick | null,
  currentTitle: string | null | undefined,
  currentTitleSource: string | null | undefined,
): pick is InitialSessionTitlePick {
  if (!pick) return false;
  const nextTitle = pick.title.trim();
  const existingTitle = (currentTitle ?? '').trim();
  const nextSource = titleSourceForPick(pick.source);
  const existingSource = (currentTitleSource ?? '').trim();
  return nextTitle !== existingTitle || nextSource !== existingSource;
}

function isAutoTitleForPriorUserMessage(title: string, priorUserMessages: string[]): boolean {
  const current = title.trim();
  if (!current) return false;
  for (let i = priorUserMessages.length - 1; i >= 0; i -= 1) {
    const prior = priorUserMessages[i];
    if (!prior?.trim()) continue;
    if (deriveHeuristicTitle(prior) === current) return true;
  }
  return false;
}

const GENERIC_FOLLOW_UP_TITLE_RE =
  /^(?:ok(?:ay)?|continue|cont|go on|keep going|next|fix it|do it|yes|no|yep|nope|what about .+)\??$/i;

function isGenericFollowUpTitle(title: string): boolean {
  return GENERIC_FOLLOW_UP_TITLE_RE.test(title.trim());
}

// A word is letters (any script, digits allowed alongside) joined at most by
// internal hyphens or apostrophes. Anything else, such as a path, file name,
// URL, snake_case name, key=value pair or email address, identifies something
// rather than describing it, so it never counts toward a title.
const WORD_TOKEN_RE = /^[\p{L}\p{M}\p{N}]+(?:['\u2019-][\p{L}\p{M}\p{N}]+)*$/u;
// Word-shaped tokens that are still IDs: UUIDs and hex hashes (with a digit,
// so words like "defaced" survive).
const ID_SHAPED_WORD_RES: RegExp[] = [
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i,
  /^(?=[0-9a-f]*\d)[0-9a-f]{7,64}$/i,
];
// Sentence punctuation around a word, not part of it.
const WORD_WRAPPER_RE = /^[("'`\u2018\u201c[]+|[)"'`\u2019\u201d\],.;:!?]+$/gu;

/** Card title Finalize uses when the session has no usable name yet. */
export const UNTITLED_SESSION_CARD_TITLE = 'Untitled session';

const PLACEHOLDER_CONTENT_TITLES = new Set([
  'new chat',
  'untitled session',
  'session work',
  'untitled change',
  'agent task completion',
  '(image attached)',
  '(file attached)',
  '(media attached)',
]);

/** The token as a topic word (lowercased), or null when it is not one. */
function contentWordOf(token: string): string | null {
  const bare = token.replace(WORD_WRAPPER_RE, '');
  if (!WORD_TOKEN_RE.test(bare) || !/\p{L}/u.test(bare)) return null;
  if (ID_SHAPED_WORD_RES.some((re) => re.test(bare))) return null;
  const word = bare.toLowerCase();
  return CONVERSATIONAL_FILLER_WORDS.has(word) ? null : word;
}

/**
 * True when a title names nothing a reader could recognise: an ID, hash, URL,
 * or path, a placeholder, a generic follow-up ("continue", "fix it"), or fewer
 * than two real words. Such titles are never written automatically, and a
 * card or PR carrying one is treated as untitled.
 */
export function isLowSignalTitle(title: string | null | undefined): boolean {
  const t = stripForwardedTitleMarkers(title).replace(/\s+/g, ' ').trim();
  if (!t) return true;
  if (PLACEHOLDER_CONTENT_TITLES.has(t.toLowerCase())) return true;
  if (isPlaceholderSessionTitle(t)) return true;
  if (isGenericFollowUpTitle(t)) return true;
  // Scripts written without spaces between words carry a whole phrase in one
  // token, so two of their characters already name something.
  // Only word-shaped tokens count, so CJK text inside a path or URL does not.
  const contentWords = t
    .split(' ')
    .map(contentWordOf)
    .filter((word): word is string => word !== null);
  const unspacedChars = contentWords.join('').match(UNSPACED_SCRIPT_CHAR_RE)?.length ?? 0;
  if (unspacedChars >= 2) return false;
  return contentWords.length < 2;
}

// Words that carry no topic on their own: acknowledgements, politeness,
// go-ahead verbs, pronouns, and connectives. A title made only of these
// ("go ahead", "sounds good", "thank you", "ok do that now") names nothing.
const CONVERSATIONAL_FILLER_WORDS = new Set([
  'a',
  'again',
  'ahead',
  'alright',
  'all',
  'also',
  'an',
  'and',
  'any',
  'anything',
  'are',
  'awesome',
  'be',
  'but',
  'can',
  'carry',
  'cont',
  'continue',
  'cool',
  'could',
  'did',
  'do',
  'does',
  'done',
  'else',
  'fine',
  'for',
  'go',
  'good',
  'got',
  'great',
  'he',
  'hello',
  'hey',
  'hi',
  'i',
  'is',
  'it',
  "it's",
  'its',
  'just',
  'keep',
  'let',
  "let's",
  'lets',
  'lgtm',
  'looks',
  'me',
  'more',
  'much',
  'my',
  'nice',
  'no',
  'nope',
  'now',
  'of',
  'ok',
  'okay',
  'on',
  'one',
  'perfect',
  'please',
  'pls',
  'proceed',
  'same',
  'she',
  'so',
  'something',
  'sounds',
  'still',
  'sure',
  'thank',
  'thanks',
  'that',
  "that's",
  'the',
  'them',
  'then',
  'there',
  'these',
  'they',
  'thing',
  'this',
  'those',
  'thx',
  'to',
  'too',
  'try',
  'ty',
  'up',
  'us',
  'very',
  'we',
  'well',
  'what',
  'with',
  'works',
  'would',
  'yeah',
  'yep',
  'yes',
  'you',
  'your',
]);

const UNSPACED_SCRIPT_CHAR_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/gu;

/**
 * Decide whether the current user turn should automatically rename a session.
 *
 * Manual names are never clobbered. Hook/card names stay pinned once written,
 * but the current turn may still promote an auto/legacy title to a hook/card
 * title when those sources are present. Legacy rows have no `title_source`, so
 * follow-up turns only treat titles as auto-owned when they still look like a
 * placeholder or exactly match the deterministic title derived from a previous
 * user message.
 */
export function pickTurnSessionTitle(
  input: TurnSessionTitlePickInput,
): InitialSessionTitlePick | null {
  const currentTitle = (input.currentTitle ?? '').trim();
  const currentTitleSource = (input.currentTitleSource ?? '').trim();
  const priorUserMessages = input.priorUserMessages ?? [];
  const isFirstUserMessage = priorUserMessages.length === 0;
  if (currentTitleSource && currentTitleSource !== 'auto') {
    return null;
  }
  const canAutoRename =
    currentTitleSource === 'auto' ||
    isPlaceholderSessionTitle(currentTitle) ||
    isAutoTitleForPriorUserMessage(currentTitle, priorUserMessages);
  if (!canAutoRename) return null;

  const explicit = (input.explicitTitle ?? '').trim();
  if (explicit) {
    return { title: explicit, source: 'hint', usedHeuristic: false };
  }
  const card = (input.linkedCardTitle ?? '').trim();
  if (card && currentTitle !== card) {
    return { title: card, source: 'card', usedHeuristic: false };
  }
  if (card) return { title: card, source: 'card', usedHeuristic: false };

  if (isFirstUserMessage) {
    const pick = pickInitialSessionTitle({
      content: input.content,
      explicitTitle: input.explicitTitle,
      linkedCardTitle: input.linkedCardTitle,
    });
    // Only heuristic titles carry the forwarded marker forward; an explicit
    // hint/card title is authoritative and replaces the marker.
    if (pick.source === 'heuristic') {
      // An opening message like a pasted UUID or "cont" would otherwise become
      // the session name, then the card title, then the PR title.
      if (isLowSignalTitle(pick.title)) return null;
      pick.title = preserveForwardedTitleSuffix(pick.title, currentTitle);
    }
    return pick;
  }

  const rawHeuristic = deriveHeuristicTitle(input.content);
  // Test on the bare title so the forwarded marker never masks a "fix it" /
  // "continue" follow-up that should be ignored.
  if (isLowSignalTitle(rawHeuristic)) return null;
  const heuristicTitle = preserveForwardedTitleSuffix(rawHeuristic, currentTitle);
  if (heuristicTitle === currentTitle) return null;

  return {
    title: heuristicTitle,
    source: 'heuristic',
    usedHeuristic: true,
  };
}

/**
 * Whether this turn should ask a model for a whole-session title.
 *
 * A heuristic pick always qualifies. With no pick, the turn still qualifies
 * when the title is auto-owned and says nothing (a placeholder, or an ID that
 * an earlier version wrote), so a low-signal opening message still ends up
 * with a real name.
 */
export function shouldUpgradeSessionTitle(input: {
  pick: InitialSessionTitlePick | null;
  currentTitle?: string | null;
  currentTitleSource?: string | null;
}): boolean {
  if (input.pick) return input.pick.usedHeuristic;
  const source = (input.currentTitleSource ?? '').trim();
  const title = (input.currentTitle ?? '').trim();
  if (source === 'auto') return isLowSignalTitle(title);
  if (!source) return isPlaceholderSessionTitle(title);
  return false;
}

export interface TurnSessionTitlePlan {
  /** Title to write synchronously, or null to leave the name alone. */
  write: InitialSessionTitlePick | null;
  /**
   * When set, ask a model for a whole-session title, replacing the name only
   * if it still equals this value.
   */
  upgradeFrom: string | null;
}

/**
 * Decide what a user turn does to the session name.
 *
 * The opening message gets a heuristic name right away. Later turns don't
 * rename synchronously once the session has a real name: the latest message's
 * first line describes that turn, not the session, so only the model's
 * whole-session title may replace it. Without a model this turn, the name
 * stays put.
 */
export function planTurnSessionTitle(
  input: TurnSessionTitlePickInput & { modelAvailable: boolean },
): TurnSessionTitlePlan {
  const pick = pickTurnSessionTitle(input);
  const currentTitle = (input.currentTitle ?? '').trim();
  const isLaterTurn = (input.priorUserMessages ?? []).length > 0;
  if (pick?.source === 'heuristic' && isLaterTurn && !isLowSignalTitle(currentTitle)) {
    return { write: null, upgradeFrom: input.modelAvailable ? currentTitle : null };
  }
  if (pick) {
    return {
      write: pick,
      upgradeFrom: pick.usedHeuristic && input.modelAvailable ? pick.title : null,
    };
  }
  const upgrade =
    input.modelAvailable &&
    !!currentTitle &&
    shouldUpgradeSessionTitle({
      pick: null,
      currentTitle,
      currentTitleSource: input.currentTitleSource,
    });
  return { write: null, upgradeFrom: upgrade ? currentTitle : null };
}

/**
 * Keyless model titling spawns a CLI, so it runs on the first three user turns
 * and every fifth after that rather than on every message.
 */
export function shouldRunCliTitleOnTurn(priorUserMessageCount: number): boolean {
  return priorUserMessageCount < 3 || priorUserMessageCount % 5 === 0;
}

/**
 * Derive a concise session title from a raw user message.
 *
 * Guarantees:
 *  - Returns a non-empty string (falls back to `'New chat'` for empty / pure-
 *    punctuation inputs).
 *  - Length is ≤ MAX_TITLE_LEN.
 *  - Never appends `'...'` — truncation happens on a word boundary.
 */
export function deriveHeuristicTitle(content: string): string {
  if (typeof content !== 'string') return 'New chat';
  const normalized = content.replace(/[\t \u00a0]+/g, ' ').trim();
  if (!normalized) return 'New chat';

  // Cheap signal: if the message is just code or contains no letters, bail.
  if (!/[A-Za-z]/.test(normalized)) {
    return truncateAtWordBoundary(normalized, MAX_TITLE_LEN) || 'New chat';
  }

  // Skip a forwarded transcript's leading framing (divider + role labels) so a
  // no-prompt forward titles from the first real content line, not the
  // `--- Forwarded from … ---` header.
  const deChromed = stripLeadingTranscriptChrome(normalized);

  // Strip leading conversational filler from the *raw first line* first so the
  // sentence-boundary logic operates on the real content. For "Hi! Please fix
  // X." the filler strip removes "Hi! Please " and leaves "fix X." for the
  // first-sentence pick — which is what we want as the title.
  const firstLine = deChromed.split(/\r?\n/, 1)[0] ?? '';
  let candidate = stripLeadingFiller(firstLine);

  if (!candidate) {
    // Filler stripping consumed the whole line — fall back to the first
    // sentence of the (de-chromed) input.
    candidate = firstSentence(deChromed);
  } else {
    candidate = firstSentence(candidate);
  }
  if (!candidate) {
    candidate = deChromed;
  }

  candidate = capitalize(candidate);
  candidate = truncateAtWordBoundary(candidate, MAX_TITLE_LEN);
  // Strip leftover quote/markup chrome the user may have wrapped the text in.
  candidate = candidate.replace(/^["'`*_]+|["'`*_]+$/g, '').trim();

  return candidate || 'New chat';
}

// Forwarded-session titles

/**
 * Compact marker appended to a forwarded session's title so it stays
 * recognisable as a fork without stealing the front of the name. Lives at the
 * END on purpose — the title itself must describe the forked work, not the
 * provenance.
 */
export const FORWARDED_TITLE_SUFFIX = ' (fwd)';

// Match one or more stacked trailing "(fwd)" markers so a re-strip never leaves
// a residual copy behind (symmetric with the nested-prefix peeler below).
const FORWARDED_SUFFIX_RE = /(?:\s*\(fwd\))+\s*$/i;
// One leading "[Fwd]" token.
const LEADING_FWD_TOKEN_RE = /^\s*\[fwd\]\s*/i;
// An "<agent>: " provenance segment that is *confirmed* to be a forwarding
// delimiter because another "[Fwd]" marker immediately follows it. The char
// class excludes ':' and brackets so it can neither span into the nested
// marker nor swallow a legitimate topic colon.
const NESTED_FWD_AGENT_SEG_RE = /^[^:[\]]*:\s*(?=\[fwd\])/i;

export function hasForwardedTitleSuffix(title: string | null | undefined): boolean {
  return FORWARDED_SUFFIX_RE.test(title ?? '');
}

/**
 * Strip every legacy forwarding marker from a title so re-forwarding neither
 * stacks provenance nor mangles the source topic.
 *
 * Two historical shapes produced these markers, and the old *session* route
 * could nest them when a forwarded session was itself forwarded:
 *   - session: "[Fwd] <agent>: <source title>"  (and nested,
 *              e.g. "[Fwd] Agent B: [Fwd] Agent A: Fix parser")
 *   - thread:  "[Fwd] <thread name>"             (name may contain a colon,
 *              e.g. "[Fwd] Parser: handle escapes")
 *
 * The peeler removes:
 *   - every leading "[Fwd]" token, and
 *   - each "<agent>: " segment ONLY when another "[Fwd]" follows it — that is
 *     the proof it is a forwarding delimiter rather than a thread-topic colon.
 *
 * The outermost/last "<agent>: " (not followed by "[Fwd]") is indistinguishable
 * from a real topic colon, so it is preserved — losing "Parser:" from
 * "Parser: handle escapes" is worse than keeping a transient "<agent>: " that
 * the auto-title flow (title_source='auto') refines away on the first turn.
 */
export function stripForwardedTitleMarkers(title: string | null | undefined): string {
  let s = (title ?? '').replace(FORWARDED_SUFFIX_RE, '');
  for (;;) {
    const marker = s.match(LEADING_FWD_TOKEN_RE);
    if (!marker) break;
    let rest = s.slice(marker[0].length);
    const agentSeg = rest.match(NESTED_FWD_AGENT_SEG_RE);
    if (agentSeg) rest = rest.slice(agentSeg[0].length);
    s = rest;
  }
  return s.trim();
}

/**
 * Append the forwarded marker to a title, keeping the whole thing within
 * `MAX_TITLE_LEN` by trimming the base on a word boundary. Idempotent: an
 * existing marker is stripped first so re-applying never doubles it.
 */
export function withForwardedTitleSuffix(title: string): string {
  const base = stripForwardedTitleMarkers(title);
  const room = MAX_TITLE_LEN - FORWARDED_TITLE_SUFFIX.length;
  const clippedBase = base.length > room ? truncateAtWordBoundary(base, room) : base;
  return `${clippedBase}${FORWARDED_TITLE_SUFFIX}`;
}

/**
 * When an auto-managed title carried the forwarded marker, keep the marker on
 * the regenerated title. Only fires for titles that already had it, so it never
 * marks a non-forwarded session.
 */
export function preserveForwardedTitleSuffix(
  newTitle: string,
  currentTitle: string | null | undefined,
): string {
  if (!newTitle) return newTitle;
  if (hasForwardedTitleSuffix(currentTitle) && !hasForwardedTitleSuffix(newTitle)) {
    return withForwardedTitleSuffix(newTitle);
  }
  return newTitle;
}

export interface ForwardedSessionTitleInput {
  /** Optional "extra instructions" the user gave the target agent. */
  prompt?: string | null;
  /** Source session/thread name to fall back to when no prompt is given. */
  sourceTitle?: string | null;
  /** Last-resort base when neither prompt nor source yields anything usable. */
  fallback?: string;
}

/**
 * Initial name for a forwarded session. Derives a topic from the forwarding
 * prompt when present (that IS the forked work), else from the source title
 * (its own markers stripped so re-forwarding stays clean), then appends the
 * `(fwd)` marker at the end. Never emits the legacy `[Fwd] <agent>:` prefix.
 *
 * Written with `title_source='auto'` by the caller so the standard turn-title
 * flow keeps refining it from the actual forked work while
 * `preserveForwardedTitleSuffix` retains the marker.
 */
export function buildForwardedSessionTitle(input: ForwardedSessionTitleInput): string {
  const prompt = (input.prompt ?? '').trim();
  const source = stripForwardedTitleMarkers(input.sourceTitle);
  const base = prompt || source || (input.fallback ?? 'Forwarded session');
  return withForwardedTitleSuffix(deriveHeuristicTitle(base));
}

/**
 * Build a compact transcript of the user's messages for whole-session theme
 * titling.
 *
 * The first message (the session anchor — usually where intent is stated) is
 * always kept; the remaining byte budget is filled with the most-recent
 * messages so the title reflects both where the session started AND where it
 * is now. Selected messages are emitted in chronological order, one per line,
 * each whitespace-collapsed and clipped on a UTF-8 codepoint boundary.
 *
 * Returns an empty string for no usable input, and a single clipped message
 * (no transcript framing) when only one message is present.
 */
export function buildTitleTranscript(userMessages: readonly string[]): string {
  const msgs = (userMessages ?? [])
    .map((m) => (typeof m === 'string' ? m : '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (msgs.length === 0) return '';
  if (msgs.length === 1) return clipUtf8StringToMaxBytes(msgs[0], MAX_CONTENT_BYTES);

  const clipped = msgs.map((m) => clipUtf8StringToMaxBytes(m, MAX_TRANSCRIPT_MESSAGE_BYTES));
  // Always keep the first message; fill the rest of the budget newest-first.
  const include = new Set<number>([0]);
  let used = Buffer.byteLength(clipped[0], 'utf-8');
  for (let i = clipped.length - 1; i >= 1; i -= 1) {
    if (include.has(i)) continue;
    const cost = Buffer.byteLength(clipped[i], 'utf-8') + 1; // +1 for the joining newline
    if (used + cost > MAX_TRANSCRIPT_BYTES) break;
    include.add(i);
    used += cost;
  }
  return [...include]
    .sort((a, b) => a - b)
    .map((i) => clipped[i])
    .join('\n');
}

// LLM-backed title generation

/**
 * Fallback text completion used when no host API key is set (or the keyed call
 * fails). Implemented by `title-completer.ts` on the session owner's engine
 * login. Returns the raw reply or null; never throws.
 */
export type TitleCompleter = (input: { system: string; content: string }) => Promise<string | null>;

export interface LlmTitleOptions {
  content: string;
  /** Fallback when no API key is configured or the keyed call fails. */
  complete?: TitleCompleter | null;
  /**
   * Ordered user messages for the session, oldest first (the latest turn
   * last). When 2+ messages are supplied the title is generated from the
   * whole-session theme rather than from `content` alone — this is what keeps
   * a session name from chasing whatever the latest turn happens to be about.
   * Omit (or pass 0–1 entries) to fall back to the single-message behaviour
   * using `content`.
   */
  messages?: readonly string[] | null;
  /** Anthropic API key. If both are set, Anthropic wins. */
  anthropicApiKey?: string | null;
  /** OpenAI API key. Used when no Anthropic key is set. */
  openaiApiKey?: string | null;
  /** Override the Anthropic model. Defaults to `DEFAULT_TITLE_ANTHROPIC_MODEL`. */
  anthropicModel?: string;
  /** Override the OpenAI model. Defaults to `DEFAULT_TITLE_OPENAI_MODEL`. */
  openaiModel?: string;
  /** Abort after this many ms. Default: 8000. */
  timeoutMs?: number;
  /** Injected fetch for tests. Defaults to `globalThis.fetch`. */
  fetchImpl?: typeof fetch;
}

const TITLE_PROMPT = [
  'You generate concise session titles for a chat app.',
  "Given the user's first message (quoted inside <message> tags), write a 4-to-8 word title that captures the topic or intent. Name the message; never answer it.",
  'Rules:',
  '- Output ONLY the title text. No quotes, no trailing punctuation, no preamble.',
  '- Title case is fine; sentence case is fine. No ALL CAPS.',
  '- Do not exceed 60 characters.',
  '- Focus on the subject, not the speaker (avoid "User wants to...").',
].join('\n');

const SESSION_TITLE_PROMPT = [
  'You generate concise session titles for a chat app.',
  "Given the user's messages from one chat session (quoted inside <messages> tags, oldest first, latest last), write a 4-to-8 word title that captures the OVERALL theme or goal of the whole session — not just the most recent message.",
  'Rules:',
  '- Output ONLY the title text. No quotes, no trailing punctuation, no preamble.',
  '- Title case is fine; sentence case is fine. No ALL CAPS.',
  '- Do not exceed 60 characters.',
  '- Capture the through-line of the session. If a later message narrows or shifts focus, prefer the dominant overall topic over any single turn.',
  '- Focus on the subject, not the speaker (avoid "User wants to...").',
].join('\n');

// Openers that start a reply to the user rather than a name for their request.
const REPLY_OPENER_RE =
  /^(?:i(?:['\u2019](?:m|ll|ve|d))?\s|i\s*can(?:['\u2019]?t|not)?\b|you(?:['\u2019](?:re|ll|ve|d))?\s|sure\b|here(?:['\u2019]s|\s+is|\s+are)\b|okay\b|ok[,!.]|certainly\b|of course\b|got it\b|sorry\b|unfortunately\b|let me\b|yes[,!.]|no[,!.]|thanks?\b|thank you\b|happy to\b|absolutely\b|as an ai\b|we(?:['\u2019](?:re|ll|ve))?\s+(?:can|will|need|should|have)\b)/i;

/** Above this many words a line is prose, not a 4-to-8 word title. */
const MAX_TITLE_WORDS = 10;

/**
 * True when a title model's raw output reads as an answer to the message
 * instead of a name for it ("I can't set up this poller from here. This
 * session is ..."). Checked on the raw text, before trimming and truncation
 * hide the evidence. Such output is dropped so the fallback title stays.
 */
export function isReplyShapedTitle(raw: string | null | undefined): boolean {
  const lines = (raw ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return false;
  if (lines.length > 1) return true;
  const line = lines[0].replace(/^["'`*_]+|["'`*_]+$/g, '').trim();
  if (REPLY_OPENER_RE.test(line)) return true;
  // Two sentences: terminator, space, then a capitalised word.
  if (/[.!?]\s+["'(]?\p{Lu}/u.test(line)) return true;
  // A sentence that would be cut mid-way by the length cap.
  const words = line.split(/\s+/).length;
  if (line.length > MAX_TITLE_LEN && words > MAX_TITLE_WORDS) return true;
  return false;
}

/** Validate and clean a title model reply; null when it is not a usable title. */
function acceptLlmTitle(raw: string | null | undefined): string | null {
  if (isReplyShapedTitle(raw)) return null;
  const cleaned = sanitizeLlmTitle(raw ?? '');
  return cleaned && !isLowSignalTitle(cleaned) ? cleaned : null;
}

function sanitizeLlmTitle(raw: string): string {
  let t = raw.trim();
  // Strip surrounding quotes / backticks.
  t = t.replace(/^["'`*_]+|["'`*_]+$/g, '');
  // Collapse internal whitespace.
  t = t.replace(/\s+/g, ' ');
  // Drop trailing punctuation except `?` / `!`.
  t = t.replace(/[.,;:]+$/, '');
  t = t.trim();
  return truncateAtWordBoundary(t, MAX_TITLE_LEN);
}

/**
 * Ask a fast LLM to produce a concise session title. Returns `null` if no API
 * key is configured, the call fails, or the response is malformed. Never
 * throws.
 */
export async function generateLlmTitle(opts: LlmTitleOptions): Promise<string | null> {
  const messages = (opts.messages ?? []).filter(
    (m): m is string => typeof m === 'string' && m.trim().length > 0,
  );
  // 2+ messages → title the whole-session theme; otherwise fall back to the
  // single-message behaviour using `messages[0]` (when present) or `content`.
  const useSessionTheme = messages.length > 1;

  let content: string;
  let systemPrompt: string;
  if (useSessionTheme) {
    // `buildTitleTranscript` already collapses whitespace and clips each
    // message + the total on UTF-8 codepoint boundaries.
    content = quoteTitleSource(buildTitleTranscript(messages), 'messages');
    systemPrompt = SESSION_TITLE_PROMPT;
  } else {
    const single = messages.length === 1 ? messages[0] : (opts.content ?? '').toString();
    // Byte-aware clip so a 4-byte emoji at the boundary doesn't end up as a
    // lone UTF-16 surrogate or a mojibake replacement char in the JSON body.
    content = quoteTitleSource(clipUtf8StringToMaxBytes(single, MAX_CONTENT_BYTES), 'message');
    systemPrompt = TITLE_PROMPT;
  }
  if (!content) return null;

  const keyed = await generateKeyedLlmTitle(opts, content, systemPrompt);
  if (keyed) return keyed;
  if (!opts.complete) return null;
  try {
    return acceptLlmTitle(await opts.complete({ system: systemPrompt, content }));
  } catch {
    return null;
  }
}

/**
 * Wrap the user's text as quoted data so the title model names it instead of
 * replying to it. Returns '' for blank input. A closing tag inside the text is
 * defanged so it cannot end the quote early.
 */
function quoteTitleSource(text: string, tag: 'message' | 'messages'): string {
  if (!text.trim()) return '';
  const body = text.replace(new RegExp(`</${tag}>`, 'gi'), `</ ${tag}>`);
  return `<${tag}>\n${body}\n</${tag}>`;
}

async function generateKeyedLlmTitle(
  opts: LlmTitleOptions,
  content: string,
  systemPrompt: string,
): Promise<string | null> {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') return null;
  // Short-circuit before allocating the AbortController + timer when no key
  // is configured — keeps the no-op path allocation-free.
  if (!opts.anthropicApiKey && !opts.openaiApiKey) return null;

  const timeoutMs = Math.max(500, opts.timeoutMs ?? 8_000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    if (opts.anthropicApiKey) {
      const model = opts.anthropicModel || DEFAULT_TITLE_ANTHROPIC_MODEL;
      const res = await fetchImpl('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'x-api-key': opts.anthropicApiKey,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model,
          max_tokens: 40,
          system: systemPrompt,
          messages: [{ role: 'user', content }],
        }),
      });
      if (!res.ok) return null;
      const json = (await res.json()) as {
        content?: Array<{ type?: string; text?: string }>;
      };
      const text = json.content?.find((b) => b.type === 'text')?.text ?? '';
      return acceptLlmTitle(text);
    }
    if (opts.openaiApiKey) {
      const model = opts.openaiModel || DEFAULT_TITLE_OPENAI_MODEL;
      const res = await fetchImpl('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        signal: controller.signal,
        headers: {
          authorization: `Bearer ${opts.openaiApiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model,
          max_tokens: 40,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content },
          ],
        }),
      });
      if (!res.ok) return null;
      const json = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const text = json.choices?.[0]?.message?.content ?? '';
      return acceptLlmTitle(text);
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// scheduleTitleUpgrade — orchestrator with TOCTOU guard

export interface ScheduleTitleUpgradeOptions {
  sessionId: string;
  /** Heuristic title we already wrote synchronously. The upgrade only takes
   *  effect if `getSessionName(sessionId)` still equals this value, so a
   *  concurrent user/system rename is never clobbered. */
  heuristicTitle: string;
  /** Raw user message text — passed unmodified to `generate`. */
  content: string;
  /**
   * Ordered user messages for the session, oldest first (latest turn last).
   * Forwarded to `generate` so the upgraded title reflects the whole-session
   * theme rather than just `content`. Omit for single-message behaviour.
   */
  messages?: readonly string[] | null;
  /** API-key config snapshot. If both are null/empty, the call is a no-op. */
  config: {
    anthropicApiKey?: string | null;
    openaiApiKey?: string | null;
  };
  /** Keyless fallback (session owner's engine login). */
  complete?: TitleCompleter | null;
  /** Read the session's current `name` from storage. Return null if missing. */
  getSessionName: (sessionId: string) => string | null;
  /** Read the session's current title ownership, when the caller stores it. */
  getSessionTitleSource?: (sessionId: string) => string | null;
  /** Persist the new title only if the current title still matches. */
  updateSessionName: (title: string, sessionId: string, expectedCurrentTitle: string) => boolean;
  /** Called after a successful rename; the caller broadcasts `session-updated`. */
  onUpgrade: (newTitle: string) => void;
  /** Generator override for tests. Defaults to `generateLlmTitle`. */
  generate?: (opts: LlmTitleOptions) => Promise<string | null>;
}

/**
 * Run the async title-upgrade flow. Never throws. Resolves to `true` when a
 * rename actually happened, `false` otherwise (no key, no upgrade, TOCTOU
 * miss, identical title, generator failure).
 *
 * The chat.ts caller does `void scheduleTitleUpgrade(...)`; the return value
 * exists for tests so they can await completion.
 */
export async function scheduleTitleUpgrade(opts: ScheduleTitleUpgradeOptions): Promise<boolean> {
  const hasKey = Boolean(opts.config.anthropicApiKey || opts.config.openaiApiKey);
  if (!hasKey && !opts.complete) return false;
  const generate = opts.generate ?? generateLlmTitle;
  try {
    const llmTitle = await generate({
      content: opts.content,
      messages: opts.messages ?? null,
      anthropicApiKey: opts.config.anthropicApiKey ?? null,
      openaiApiKey: opts.config.openaiApiKey ?? null,
      complete: opts.complete ?? null,
    });
    // Keep the forwarded marker if the synchronous title we are upgrading had
    // one, so the LLM refinement still reads as a fork.
    const finalTitle = preserveForwardedTitleSuffix(llmTitle ?? '', opts.heuristicTitle);
    if (!finalTitle || finalTitle === opts.heuristicTitle) return false;
    const currentName = opts.getSessionName(opts.sessionId);
    if (currentName !== opts.heuristicTitle) return false;
    if (opts.getSessionTitleSource && opts.getSessionTitleSource(opts.sessionId) !== 'auto') {
      return false;
    }
    const updated = opts.updateSessionName(finalTitle, opts.sessionId, opts.heuristicTitle);
    if (!updated) return false;
    opts.onUpgrade(finalTitle);
    return true;
  } catch {
    return false;
  }
}
