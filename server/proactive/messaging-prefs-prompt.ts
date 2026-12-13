/**
 * The user's messaging preferences ("Don't message me about this again") in
 * the hub assistant's prompt, for every channel.
 *
 * Kind + scope preferences already stop matching offers from being created
 * (`check.ts`). The labels go into the prompt too, so the assistant's own
 * free-form messages respect them, and so free-text preferences saved from
 * chat (no kind) have any effect at all.
 *
 * The hub preamble lists them for a new engine session. A resumed engine
 * session never re-reads the system prompt, so when the list changes after
 * a session last saw it, the next turn in that session gets a notice with
 * the current list (`hub_messaging_prefs_prompt_seen` stores what it saw).
 */
import { createHash } from 'crypto';
import type Database from 'better-sqlite3';
import { getDb } from '../db.js';
import { listSuppressions } from './offers-store.js';

const LABEL_MAX = 200;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS hub_messaging_prefs_prompt_seen (
    session_id TEXT PRIMARY KEY,
    digest TEXT NOT NULL,
    seen_at TEXT NOT NULL
  );
`;

const initialized = new WeakSet<Database.Database>();

function db(): Database.Database {
  const d = getDb();
  if (!initialized.has(d)) {
    d.exec(SCHEMA);
    initialized.add(d);
  }
  return d;
}

function clip(value: string): string {
  const clean = value.replace(/\s+/g, ' ').replace(/`/g, "'").trim();
  return clean.length > LABEL_MAX ? `${clean.slice(0, LABEL_MAX - 1)}…` : clean;
}

/** The user's preference labels, newest first. */
export function messagingPreferenceLabels(userId: string | null | undefined): string[] {
  if (!userId) return [];
  return listSuppressions(userId)
    .map((s) => clip(s.label))
    .filter(Boolean);
}

const SAVE_LINE =
  'When the user says "stop telling me about X" (or "don\'t message me about this"), save it: ' +
  '`ah-api.sh POST /api/me/server-agent/suppressions -d \'{"label":"<short label>"}\'`. For one of ' +
  'your proactive items add `"offerId":"<id>"` (this subject only; add `"scope":"kind"` for ' +
  'everything of its kind), or `"kind":"<offer kind>"` for a whole kind. Then confirm in one line.';

/** The preamble section: the saved list plus how to add to it. */
export function buildMessagingPrefsSection(labels: readonly string[]): string {
  const lines = ['### What the user does not want to hear about', ''];
  if (labels.length > 0) {
    lines.push(
      'The user asked not to be messaged about these. Do not raise them unprompted, in proactive ' +
        'items or in your own messages. Answer if the user asks about them directly.',
      '',
      ...labels.map((l) => `- ${l}`),
      '',
    );
  }
  lines.push(SAVE_LINE, '');
  return lines.join('\n');
}

function digestOf(labels: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify(labels)).digest('hex').slice(0, 32);
}

function seenDigest(sessionId: string): string | null {
  const row = db()
    .prepare('SELECT digest FROM hub_messaging_prefs_prompt_seen WHERE session_id = ?')
    .get(sessionId) as { digest: string } | undefined;
  return row?.digest ?? null;
}

/** The user-turn notice for a changed list, or '' when unchanged. */
export function buildMessagingPrefsNotice(labels: readonly string[]): string {
  if (labels.length === 0) {
    return '[Messaging preferences changed] The user has no saved "don\'t message me about" preferences now. Earlier ones no longer apply.';
  }
  return [
    '[Messaging preferences changed] The user\'s current "don\'t message me about" list. It replaces any earlier list. Do not raise these unprompted:',
    ...labels.map((l) => `- ${l}`),
  ].join('\n');
}

/**
 * Notice for this turn plus the digest to record once the CLI starts. A new
 * engine session reads the list from its preamble, so it gets no notice but
 * still records the digest. Best-effort: never blocks the turn.
 */
export function messagingPrefsContextForTurn(
  sessionId: string,
  userId: string | null,
  opts: { newEngineSession: boolean },
): { notice: string; digest: string | null } {
  try {
    const labels = messagingPreferenceLabels(userId);
    const digest = digestOf(labels);
    const seen = seenDigest(sessionId);
    if (seen === digest) return { notice: '', digest: null };
    // Nothing saved and nothing shown before: no row needed yet.
    if (seen === null && labels.length === 0) return { notice: '', digest: null };
    // A new engine session reads this turn's preamble, which lists them.
    if (opts.newEngineSession) return { notice: '', digest };
    return { notice: buildMessagingPrefsNotice(labels), digest };
  } catch (err) {
    console.warn(
      `[proactive] messaging prefs context failed (${sessionId}): ${(err as Error).message}`,
    );
    return { notice: '', digest: null };
  }
}

/** Record the list digest the assistant was shown in `sessionId`. */
export function markMessagingPrefsSeen(
  sessionId: string,
  digest: string,
  now: Date = new Date(),
): void {
  db()
    .prepare(
      `INSERT INTO hub_messaging_prefs_prompt_seen (session_id, digest, seen_at) VALUES (?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET digest = excluded.digest, seen_at = excluded.seen_at`,
    )
    .run(sessionId, digest, now.toISOString());
}
