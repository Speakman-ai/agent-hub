/**
 * What a draft may not be, whoever wrote it. The agent's instructions say the same, but
 * nothing depends on them: a draft is checked when it is handed in, when a person edits it,
 * and again right before it leaves. No IO.
 */
import { parse as parseDomain } from 'tldts';
import { buildRedactionConfig, redactText } from './logs/log-redaction.js';
import { socialPlatformOf, hostOfUrl } from './outreach-platforms.js';
import { validateBrowserNavigationUrl } from './browser-navigation-url.js';
import {
  OUTREACH_FORM_PLACEHOLDERS,
  type OutreachForm,
  type OutreachKind,
  type OutreachRules,
  type OutreachSettings,
  type OutreachTarget,
} from '../shared/utils/outreach.js';

export interface DraftContent {
  kind: OutreachKind;
  target: OutreachTarget;
  reason: string;
  subject: string;
  text: string;
  rules: OutreachRules | null;
  form: OutreachForm | null;
}

export const SUBJECT_MAX = 150;
export const MESSAGE_MAX = 3_000;
export const TEXT_MAX = 10_000;

// --- People -----------------------------------------------------------------

/** One address, as strict as needed to be sure that it is one. */
export const isOneAddress = (address: string): boolean =>
  address.length <= 254 &&
  /^[A-Za-z0-9](?:[A-Za-z0-9._%+-]{0,62}[A-Za-z0-9])?@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,24}$/.test(
    address,
  ) &&
  !address.includes('..');

/** The same for every spelling that reaches one mailbox. */
export function addressKey(address: string): string {
  const [local = '', rawDomain = ''] = address.trim().toLowerCase().split('@');
  const domain = rawDomain === 'googlemail.com' ? 'gmail.com' : rawDomain;
  const base = local.split('+')[0]!;
  return `${domain === 'gmail.com' ? base.replaceAll('.', '') : base}@${domain}`;
}

export const nameKey = (name: string): string =>
  name
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

/** Mailboxes that exist for something else than being written to about a product. */
const NOT_FOR_OUTREACH =
  /^(?:abuse|postmaster|hostmaster|webmaster|no-?reply|do-?not-?reply|mailer-daemon|security|privacy|dpo|legal|dmca|billing|invoices?|unsubscribe|root|admin)$/i;

// --- Text -------------------------------------------------------------------

/** Code points nobody sees, which could hide a link or turn text around. */
const HIDDEN_RANGES: ReadonlyArray<readonly [number, number]> = [
  ...([
    [0xad, 0xad],
    [0x34f, 0x34f],
    [0x61c, 0x61c],
    [0x115f, 0x1160],
  ] as const),
  ...([
    [0x17b4, 0x17b5],
    [0x180e, 0x180e],
    [0x200b, 0x200f],
    [0x2028, 0x202e],
  ] as const),
  ...([
    [0x2060, 0x206f],
    [0x3164, 0x3164],
    [0xfeff, 0xfeff],
    [0xffa0, 0xffa0],
  ] as const),
  [0xe0000, 0xe007f],
];
const hasHidden = (text: string): boolean =>
  [...text].some((c) => {
    const code = c.codePointAt(0)!;
    return HIDDEN_RANGES.some(([from, to]) => code >= from && code <= to);
  });
const hasControl = (text: string): boolean =>
  [...text].some((c) => (c < ' ' && c !== '\n' && c !== '\t') || c === '\u007f');

const plain = (text: string): string => text.normalize('NFKC').replace(/[。｡．]/g, '.');

const URL_LIKE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"'`)\]}]+/giu;
const DOMAIN_LIKE =
  /(?<![\p{L}\p{N}_-])(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+[\p{L}][\p{L}\p{N}-]*[\p{L}\p{N}]/gu;

/** What in a text a mail program or a website could turn into a link, as hosts. */
export function linkedHosts(text: string): string[] {
  const clean = plain(text);
  const hosts = new Set<string>();
  for (const [url] of clean.matchAll(URL_LIKE)) hosts.add(hostOfUrl(url) ?? url.slice(0, 80));
  const rest = clean.replace(URL_LIKE, ' ');
  for (const [name] of rest.matchAll(DOMAIN_LIKE)) {
    // "Node.js" and "e.g" have no public ending.
    if (parseDomain(name).isIcann) hosts.add(name.toLowerCase());
  }
  for (const [scheme] of rest.matchAll(
    /\b(?:mailto|tel|sms|javascript|data|file|skype|facetime):/gi,
  ))
    hosts.add(scheme.toLowerCase());
  return [...hosts];
}

/** Every link to the app gets this campaign and no other, so that its visits can be found. */
export function withCampaign(text: string, ownHosts: readonly string[], campaign: string): string {
  return text.replace(URL_LIKE, (match) => {
    const end = /[.,;:!?]+$/.exec(match)?.[0] ?? '';
    const link = match.slice(0, match.length - end.length);
    if (!ownHosts.includes(hostOfUrl(link) ?? '')) return match;
    const url = new URL(link);
    for (const name of [...url.searchParams.keys()]) {
      if (/^utm_/i.test(name)) url.searchParams.delete(name);
    }
    url.searchParams.set('utm_campaign', campaign);
    return `${url.href}${end}`;
  });
}

const SECRETS = buildRedactionConfig({});
const holdsSecret = (text: string): boolean => {
  // Campaign tags are the Hub's own.
  const own = text.replace(/utm_campaign=outreach-[a-z]+-[0-9a-f]{6}/g, '');
  return redactText(own, SECRETS).value !== own;
};

const FAKE_THREAD =
  /^\s*[[(]?\s*(?:re|fwd?|aw|wg|sv|vs|antw|tr|rv|odp|r)\s*(?:\[\d+\]|\(\d+\))?\s*[\])]?\s*:/i;
const FALSE_URGENCY =
  /\b(?:urgent|act now|last chance|final (?:notice|reminder|warning)|expires? (?:today|tonight|soon)|immediate(?:ly)? (?:action|response)|action required|response required|time[- ]sensitive|account (?:suspended|locked|on hold)|overdue|invoice|payment (?:due|failed)|you(?:'|’)?ve won|limited time|hurry)\b/i;
const FAKE_ACQUAINTANCE =
  /\b(?:as (?:we )?(?:discussed|agreed|promised)|(?:great|good|nice|lovely) (?:to (?:meet|see|speak|talk)|meeting|seeing|speaking|talking)|(?:following|follow) up on (?:our|my|your)|our (?:last |recent |earlier )?(?:conversation|call|chat|meeting|discussion)|(?:since|when) we (?:last )?(?:met|spoke|talked)|we (?:met|spoke|talked)|long time no see|you asked (?:me|us) (?:to|for)|per your request|as requested|my (?:last|previous|earlier) (?:e-?mail|message))\b/i;
const CLAIMS_A_HAND =
  /\b(?:i (?:personally |just )?(?:wrote|typed|am writing|'m writing) (?:this|to you) (?:personally|myself|by hand)|(?:hand-?written|typed by hand|not (?:an? )?(?:automated|ai|bot|mass|bulk)))\b/i;

// --- Likeness ---------------------------------------------------------------

/**
 * How much of the shorter text is in the other, from 0 to 1: the share of its runs of three
 * words that both have, without links, punctuation and case.
 */
export function likeness(a: string, b: string): number {
  const runs = (text: string): Set<string> => {
    const words =
      plain(text)
        .replace(URL_LIKE, ' ')
        .toLowerCase()
        .match(/[\p{L}\p{N}]+/gu) ?? [];
    if (words.length < 3) return new Set(words);
    return new Set(words.slice(2).map((_, i) => words.slice(i, i + 3).join(' ')));
  };
  const [x, y] = [runs(a), runs(b)];
  const [small, large] = x.size <= y.size ? [x, y] : [y, x];
  if (small.size === 0) return 0;
  return [...small].filter((run) => large.has(run)).length / small.size;
}
/** From here on two community posts count as the same text. */
export const SAME_TEXT = 0.5;
/** How long an earlier post is compared with. */
export const SAME_TEXT_DAYS = 90;

// --- The checks -------------------------------------------------------------

const publicHttps = (url: string | undefined): boolean =>
  !!url && /^https:\/\//i.test(url) && validateBrowserNavigationUrl(url, {}).ok;

/** Fields a directory entry has no business filling in. */
const FORBIDDEN_FIELD =
  /pass(?:word|phrase|code)|\bpin\b|captcha|credit|\bcards?\b|cardnumber|\bcc\b|\bcvc\b|\bcvv\b|\biban\b|sort code|account number|\bvat\b|\btax(?:es)?\b|social security|date of birth|birthday|\bbday\b|phone|\bmobile\b|\btel\b/i;

/**
 * Whether any of these names such a field: a label, a selector, or what the page itself says
 * of it. `card_number` and `cardNumber` read like "card number".
 */
export const isForbiddenField = (names: ReadonlyArray<string | null | undefined>): boolean =>
  names.some(
    (name) =>
      !!name &&
      FORBIDDEN_FIELD.test(
        name.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[^\p{L}\p{N}]+/gu, ' '),
      ),
  );
/** Buttons that do something else than handing in an entry. */
export const FORBIDDEN_BUTTON =
  /\b(?:pay|buy|purchase|checkout|order|subscribe|upgrade|sign ?up|sign ?in|log ?in|register|create (?:an )?account|continue with|donate)\b/i;

/** Why this may not be a draft, in sentences for whoever wrote it. Empty when it may. */
export function draftProblems(draft: DraftContent, ctx: { ownHosts: readonly string[] }): string[] {
  const { kind, target, subject, text, rules, form } = draft;
  const problems: string[] = [];
  const check = (ok: boolean, problem: string) => {
    if (!ok) problems.push(problem);
  };
  const parts = [
    ...[target.name, subject, text, draft.reason, ...(rules?.quotes ?? [])],
    ...(form?.fields ?? []).flatMap((f) => [f.label, f.value]),
  ];
  check(!!target.name.trim() && target.name.length <= 200, 'The target needs a name.');
  check(!/[\r\n]/.test(target.name), 'The name of the target has a line break in it.');
  check(!!draft.reason.trim(), 'It needs a reason why this target was picked.');
  check(
    !parts.some((p) => hasHidden(p) || hasControl(p.replaceAll('\r\n', '\n'))),
    'It has characters in it that nobody can see.',
  );
  check(
    ![subject, text, ...(form?.fields ?? []).map((f) => f.value)].some(holdsSecret),
    'It has something in it that looks like a secret, a key or a token.',
  );

  const outgoing = [subject, text, ...(form?.fields ?? []).map((f) => f.value)].map((value) =>
    Object.values(OUTREACH_FORM_PLACEHOLDERS).reduce((v, p) => v.replaceAll(p, ''), value),
  );
  const foreign = [...new Set(outgoing.flatMap(linkedHosts))].filter(
    (host) => !ctx.ownHosts.includes(host),
  );
  check(
    foreign.length === 0,
    `Links may only point to the app itself (${ctx.ownHosts.join(', ') || 'which has no address yet'}), not to: ${foreign.join(', ')}.`,
  );

  if (kind !== 'directory') {
    check(!!text.trim(), 'It has no text.');
    check(text.length <= (kind === 'message' ? MESSAGE_MAX : TEXT_MAX), 'The text is too long.');
  }
  if (kind === 'message' || kind === 'announcement') {
    check(
      !!subject.trim() && subject.length <= SUBJECT_MAX && !/[\r\n]/.test(subject),
      `It needs a subject of one line and at most ${SUBJECT_MAX} characters.`,
    );
    check(
      !FAKE_THREAD.test(plain(subject)),
      'The subject pretends to be a reply or a forwarded message.',
    );
    check(
      !FALSE_URGENCY.test(plain(subject)),
      'The subject claims an urgency or a debt that is not there.',
    );
  }
  if (kind === 'message') {
    const address = target.address ?? '';
    check(isOneAddress(address), 'A message goes to exactly one email address.');
    check(
      !NOT_FOR_OUTREACH.test(address.split('@')[0]!),
      'This mailbox is not there for messages about a product.',
    );
    check(
      /\p{L}{2}/u.test(target.name) && !target.name.includes('@') && !/[,;&/]/.test(target.name),
      'A message goes to one named person.',
    );
    check(
      publicHttps(target.sourceUrl),
      'It needs `sourceUrl`: the public https page where this person publishes the address for work.',
    );
    check(
      !socialPlatformOf(target.sourceUrl ?? ''),
      'The address was taken from a social platform. Use one a person publishes on a site of their own or of their organization.',
    );
    check(
      !FAKE_ACQUAINTANCE.test(plain(`${subject}\n${text}`)),
      'It claims that the sender and this person know each other or spoke before.',
    );
    check(!CLAIMS_A_HAND.test(plain(text)), 'It claims that a person wrote it by hand.');
  }
  if (kind === 'community_post') {
    check(publicHttps(target.url), 'It needs `url`: the https address of the community.');
    check(
      !!rules && rules.quotes.some((q) => q.trim().length >= 10),
      'It has to quote the rules of the community, word for word.',
    );
    check(publicHttps(rules?.url), 'It needs the https address of the page the rules are on.');
  }
  if (kind === 'directory') {
    check(publicHttps(target.url), "It needs `url`: the https address of the directory's form.");
    const platform = socialPlatformOf(target.url ?? '');
    check(!platform, `${platform} is a social platform. Agent Hub submits nothing there.`);
    check(!!form && form.fields.length > 0 && !!form.submit, 'It needs the fields of the form.');
    for (const f of form?.fields ?? []) {
      check(
        !isForbiddenField([f.label, f.selector]),
        `"${f.label}" is not filled in for a directory: it is for an account, a payment or a phone number.`,
      );
    }
  }
  return problems;
}

// --- What leaves ------------------------------------------------------------

/**
 * A message as it is sent. The lines under it are the Hub's, so that no draft can lack them:
 * who it is from with a postal address, that it is advertising and how it was written, where
 * the address is from, and how to opt out.
 */
export function messageText(
  text: string,
  target: OutreachTarget,
  sender: Pick<OutreachSettings, 'senderName' | 'senderAddress'>,
  appName: string,
): string {
  const address = sender.senderAddress.split(/\s*\n\s*/).join(', ');
  return [
    text.trim(),
    '',
    '-- ',
    sender.senderName || '[your name is not set]',
    address || '[your postal address is not set]',
    '',
    `This message advertises ${appName}. It was written with an automated assistant. I found your address at ${target.sourceUrl ?? 'a public page'}.`,
    'If you do not want to hear from me, just reply and say so. You will not get another message about this either way.',
  ].join('\n');
}
