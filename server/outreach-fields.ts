/**
 * Which fields of a form outreach never fills in, in one place. Asked about the draft when
 * it is handed in, and about the page itself right before each field is filled in. Only the
 * second counts: what a draft calls a field is there for the person who reads it. No IO.
 */

/** What is known of one field. From a page, or only its `names` from a draft. */
export interface FieldFacts {
  /** The type as the browser takes it, such as `tel`, `textarea` or `select-one`. */
  type?: string;
  autocomplete?: string;
  /** Labels, name, id, placeholder and the like. */
  names: readonly string[];
}

interface Forbidden {
  what: string;
  types?: readonly string[];
  /** Tokens of the autocomplete attribute. */
  tokens?: RegExp;
  words: RegExp;
}

const FORBIDDEN: readonly Forbidden[] = [
  {
    what: 'a password or a sign-in code',
    types: ['password'],
    tokens: /^(?:current-password|new-password|one-time-code|webauthn)$/,
    words:
      /pass ?(?:word|phrase|code)|passwort|kennwort|contrase[nñ]a|mot de passe|\bpin\b|\botp\b|one time code|captcha/,
  },
  { what: 'a file', types: ['file'], words: /\bupload\b/ },
  {
    what: 'a payment',
    tokens: /^(?:cc-.+|transaction-.+)$/,
    words:
      /credit|\bcards?\b|cardnumber|kreditkarte|\bcc\b|\bcvc\b|\bcvv\b|\biban\b|\bbic\b|sort code|routing number|account number|kontonummer/,
  },
  {
    what: 'a phone number',
    types: ['tel'],
    tokens: /^tel(?:-.+)?$/,
    words: /phone|telefon|t[eé]l[eé]fono|\bmobile\b|handynummer|whatsapp|\btel\b|\bfax\b/,
  },
  {
    what: 'a postal address',
    tokens: /^(?:street-address|address-line\d|address-level\d|postal-code)$/,
    words:
      /\baddress(?:es)?\b|\baddr\b|\badresse\b|anschrift|direcci[oó]n|street|stra(?:ß|ss)e|post(?:al)? ?code|\bzip\b|zipcode|postleitzahl|\bplz\b|code postal/,
  },
  {
    what: 'a national or tax number',
    words:
      /\bssn\b|social (?:security|insurance)|national (?:id\b|identi|insurance)|identity (?:card|number)|\bid (?:card|number)|passport|driv(?:er ?s|ing) licen[cs]e|ausweis|steuer(?:nummer| ?id)|\bvat\b|\btax(?:es)?\b/,
  },
  {
    what: 'a date of birth',
    tokens: /^bday(?:-.+)?$/,
    words: /date of birth|birth ?(?:date|day|year)|\bdob\b|\bbday\b|geburts(?:datum|tag)/,
  },
];

/** Addresses nobody can be visited at. */
const NOT_POSTAL =
  /\b(?:e ?mail|web ?(?:site|page)?|site|internet|url|home ?page|app) (?:address(?:es)?|addr|adresse)\b|\badresse (?:e ?mail|web|url|internet)\b/g;

/** `card_number` and `cardNumber` read like "card number". */
const plain = (name: string): string =>
  name
    .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(NOT_POSTAL, 'location');

/** What the field is for, when that is something outreach never fills in, or null. */
export function forbiddenField({ type = '', autocomplete = '', names }: FieldFacts): string | null {
  const tokens = autocomplete.toLowerCase().split(/\s+/).filter(Boolean);
  const words = names.map(plain);
  return (
    FORBIDDEN.find(
      (f) =>
        f.types?.includes(type.toLowerCase()) ||
        tokens.some((t) => f.tokens?.test(t)) ||
        words.some((w) => f.words.test(w)),
    )?.what ?? null
  );
}

/** Controls whose purpose a label can tell. Any other is left alone. */
const KNOWN_TYPES = new Set([
  ...['text', 'email', 'url', 'search', 'number', 'date', 'month'],
  ...['checkbox', 'radio', 'textarea', 'select-one', 'select-multiple'],
]);

/** Why this field of a page is not filled in, or null. `labels`: what a visitor is told it is. */
export function fieldRefusal(
  field: FieldFacts & { labels: readonly string[] },
  calledInDraft: string,
): string | null {
  const shown = field.labels
    .find((l) => l.trim())
    ?.replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  const which = `in the field the draft calls "${calledInDraft}"${shown ? `, which the page calls "${shown}"` : ''}`;
  const what = forbiddenField(field);
  if (what) return `The page wants ${what} ${which}. Agent Hub never fills that in.`;
  if (!shown || !KNOWN_TYPES.has(field.type ?? '')) {
    return `Agent Hub cannot tell what the page wants ${which}.`;
  }
  return null;
}
