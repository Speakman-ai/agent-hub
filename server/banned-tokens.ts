import { createHash } from 'crypto';

/**
 * Identifiers a repo bans from its tree and commit messages (a private project
 * name, say), listed in the repo itself at `BANNED_TOKENS_PATH`. They are
 * stored as hashes so the list does not publish the names it protects, and so
 * a history rewrite that replaces those names cannot neuter it.
 *
 * Both sides read that one file through this module: the repo's own tests, and
 * the Hub when it writes a commit message (`native-pr/commit-message-check.ts`).
 *
 * To add a token (lowercase, no separators): `printf %s '<token>' | sha256sum`
 * for `sha256`, and `rollingHash('<token>')` (e.g. via `npx tsx -e`) for
 * `rolling`. Never commit the literal.
 */
export const BANNED_TOKENS_PATH = '.agent-hub/banned-tokens.json';

export interface BannedToken {
  /** SHA-256 hex of the lowercased token with separators removed. */
  sha256: string;
  /** Token length; only same-length windows are checked. */
  length: number;
  /**
   * `rollingHash(token)`: a 31-bit fingerprint used only to skip SHA-256 on
   * windows that cannot match. Far too small to identify the token.
   */
  rolling: number;
  label: string;
}

/**
 * The list comes from whatever a branch commits, and matching runs
 * synchronously on the Hub, so both factors of its cost are capped.
 */
export const MAX_TOKEN_LENGTH = 64;
export const MAX_TOKENS = 100;

/** Parse the list file. Throws on anything malformed: a skipped entry would be a silent gap. */
export function parseBannedTokens(raw: string): BannedToken[] {
  const tokens = (JSON.parse(raw) as { tokens?: unknown } | null)?.tokens;
  if (!Array.isArray(tokens)) throw new Error('expected an object with a "tokens" array');
  if (tokens.length > MAX_TOKENS) throw new Error(`more than ${MAX_TOKENS} tokens`);
  return tokens.map((entry: Partial<BannedToken> | null, i) => {
    const { sha256, length, rolling, label } = entry ?? {};
    if (
      typeof sha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(sha256) ||
      !Number.isInteger(length) ||
      length! <= 0 ||
      length! > MAX_TOKEN_LENGTH ||
      !Number.isInteger(rolling) ||
      rolling! < 0 ||
      rolling! >= MOD ||
      typeof label !== 'string' ||
      !label.trim()
    ) {
      throw new Error(
        `token ${i + 1} needs a valid sha256, length (1 to ${MAX_TOKEN_LENGTH}), rolling and label`,
      );
    }
    return { sha256, length: length!, rolling: rolling!, label };
  });
}

const MOD = 2147483647; // 2^31 - 1
const BASE = 131;

/** Polynomial rolling hash mod 2^31-1 (all intermediates stay below 2^53). */
export function rollingHash(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * BASE + s.charCodeAt(i)) % MOD;
  return h;
}

function powMod(exp: number): number {
  let r = 1;
  for (let i = 0; i < exp; i++) r = (r * BASE) % MOD;
  return r;
}

interface TokenMatch {
  /** Range in the original text, including any separator inside the match. */
  start: number;
  end: number;
  label: string;
}

/** Lowercase without moving any offset (a few characters lowercase to two). */
function lowerInPlace(text: string): string {
  const lower = text.toLowerCase();
  if (lower.length === text.length) return lower;
  return text.replace(/[\u0080-\uffff]/g, (c) => c.toLowerCase().charAt(0)).toLowerCase();
}

/**
 * Text is split into lowercase alphanumeric words, and every banned-length
 * window of each word and of each adjacent pair joined without a separator is
 * checked. So `FooBar`, `foo-bar`, `FOO_BAR`, `Foo Bar`, `FooBarDev`,
 * `myfoo-bar`, and a comment-wrapped `Foo\n * Bar` all match a banned `foobar`.
 */
function matchTokens(text: string, banned: readonly BannedToken[]): TokenMatch[] {
  if (banned.length === 0) return [];
  const words = [...lowerInPlace(text).matchAll(/[a-z0-9]+/g)].map((m) => ({
    text: m[0],
    start: m.index,
  }));
  const byLength = new Map<number, { lead: number; tokens: BannedToken[] }>();
  for (const b of banned) {
    const entry = byLength.get(b.length) ?? { lead: powMod(b.length - 1), tokens: [] };
    entry.tokens.push(b);
    byLength.set(b.length, entry);
  }
  const found: TokenMatch[] = [];
  words.forEach((word, w) => {
    // The pair covers both words and every window spanning the join, so a
    // lone word only needs checking when it is the last one.
    const next = words[w + 1];
    const candidate = word.text + (next?.text ?? '');
    const offset = (i: number) =>
      i < word.text.length ? word.start + i : next.start + i - word.text.length;
    for (const [len, { lead, tokens }] of byLength) {
      if (candidate.length < len) continue;
      let h = rollingHash(candidate.slice(0, len));
      for (let i = 0; ; i++) {
        let digest: string | undefined;
        for (const t of tokens) {
          if (h !== t.rolling) continue;
          digest ??= createHash('sha256')
            .update(candidate.slice(i, i + len))
            .digest('hex');
          if (digest === t.sha256) {
            found.push({ start: offset(i), end: offset(i + len - 1) + 1, label: t.label });
          }
        }
        if (i + len >= candidate.length) break;
        h = (h - ((candidate.charCodeAt(i) * lead) % MOD) + MOD) % MOD;
        h = (h * BASE + candidate.charCodeAt(i + len)) % MOD;
      }
    }
  });
  return found;
}

/** Labels of the banned tokens found in `text`. */
export function findBannedTokens(text: string, banned: readonly BannedToken[]): string[] {
  return [...new Set(matchTokens(text, banned).map((m) => m.label))];
}

export const REDACTION_PLACEHOLDER = '[redacted]';

/** Replace every banned token with a neutral placeholder; `labels` says what was hit. */
export function redactBannedTokens(
  text: string,
  banned: readonly BannedToken[],
): { text: string; labels: string[] } {
  const matches = matchTokens(text, banned).sort((a, b) => a.start - b.start);
  let out = '';
  let pos = 0;
  for (let i = 0; i < matches.length; ) {
    const { start } = matches[i];
    let { end } = matches[i];
    for (i++; i < matches.length && matches[i].start < end; i++) {
      end = Math.max(end, matches[i].end);
    }
    // Keep line breaks inside the match, so a subject never joins its body.
    const breaks = text.slice(start, end).replace(/[^\n]/g, '');
    out += text.slice(pos, start) + REDACTION_PLACEHOLDER + breaks;
    pos = end;
  }
  return { text: out + text.slice(pos), labels: [...new Set(matches.map((m) => m.label))] };
}
