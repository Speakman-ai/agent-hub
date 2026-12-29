/**
 * Made-up text for the generated Hub: short titles, prose, and Markdown with the
 * things that break layouts (long words, wide tables, code, emoji, right-to-left
 * text). Long texts are cut from a pool made once, so megabytes take no time.
 */
import { random, type Random } from './random.js';

const VERBS = (
  'Add Allow Archive Batch Cache Check Clear Collapse Convert Document Export Filter Fix ' +
  'Group Hide Highlight Import Keep Limit Load Merge Move Paginate Persist Print Raise ' +
  'Refresh Remove Rename Restore Retry Round Save Send Shorten Show Skip Sort Split Validate'
).split(' ');
const ADJECTIVES = (
  'archived broken cached daily delayed duplicate empty expired failed filtered grouped hidden ' +
  'imported invalid late missing monthly nested old overdue partial pending printed recent ' +
  'rejected scheduled shared slow split stale unpaid unread weekly'
).split(' ');
const NOUNS = (
  'account address amount approval attachment balance batch booking budget calendar category ' +
  'column comment contract currency customer deadline delivery deposit discount draft entry ' +
  'export field folder forecast invoice item label ledger line location message note order ' +
  'page payment period permission price product quote receipt record refund reminder report ' +
  'request role route row schedule search section setting shift statement status stock summary ' +
  'supplier tab task tax team template total transfer upload user view warehouse'
).split(' ');
const PLACES = (
  'after a reload|for every role|in the archive|in the export|in the monthly report|on a phone|' +
  'on the board|on the first page|on the settings page|when the list is empty|' +
  'when two people save|with a slow connection|without a date|across time zones'
).split('|');
const SENTENCES: ReadonlyArray<(r: Random) => string> = [
  (r) => `The ${r.pick(ADJECTIVES)} ${r.pick(NOUNS)} is read before the ${r.pick(NOUNS)} is saved.`,
  (r) => `Each ${r.pick(NOUNS)} keeps its ${r.pick(NOUNS)}, even ${r.pick(PLACES)}.`,
  (r) => `This changed the ${r.pick(NOUNS)} list, so the ${r.pick(NOUNS)} count is right again.`,
  (r) => `A ${r.pick(NOUNS)} without a ${r.pick(NOUNS)} is left out ${r.pick(PLACES)}.`,
  (r) => `We tried a second ${r.pick(NOUNS)} table, but it made the ${r.pick(NOUNS)} page slower.`,
  (r) => `Open the ${r.pick(NOUNS)} tab and compare it with the ${r.pick(ADJECTIVES)} one.`,
  (r) => `It takes ${r.int(2, 900)} ms with ${r.int(10, 9000)} rows.`,
  (r) => `Nobody relies on the ${r.pick(ADJECTIVES)} ${r.pick(NOUNS)} any more.`,
  (r) => `Two tests cover the ${r.pick(NOUNS)}: one ${r.pick(PLACES)}, one with a wrong value.`,
];
const EMOJI = ['🚢', '✅', '⚠️', '🧾', '👩‍💻', '🇳🇱', '📦', '🔥'];

/** Longer than any line on a phone, and nowhere to break it. */
const LONG_WORD = 'Rekeningafschriftverwerkingsprogrammaconfiguratiebestandsnaam';
const LONG_PATH =
  'src/modules/reporting/exporters/spreadsheet/__fixtures__/monthly-statement-with-corrections.expected.json';
export const RTL_TITLE = 'إعادة ترتيب الفواتير حسب تاريخ الاستحقاق';
const RTL_PARAGRAPH =
  'يجب أن تظهر الفاتورة الأقدم أولاً، ثم تأتي بقية الفواتير حسب التاريخ.\n\n' +
  'החשבונית הישנה ביותר מופיעה ראשונה, ואחריה כל השאר לפי הסדר.';

export function capitalized(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Sounds like a change someone asked for. */
export function changeTitle(r: Random): string {
  const what = `${r.chance(0.6) ? `${r.pick(ADJECTIVES)} ` : ''}${r.pick(NOUNS)}`;
  const where = r.chance(0.6) ? ` ${r.pick(PLACES)}` : '';
  return `${r.pick(VERBS)} the ${what}${r.chance(0.3) ? ` ${r.pick(NOUNS)}` : ''}${where}`;
}

export function topic(r: Random): string {
  return `${capitalized(r.pick(NOUNS))} ${r.pick(NOUNS)} ${r.pick(['rules', 'flow', 'storage', 'checks', 'format', 'limits'])}`;
}

export function sentences(r: Random, count: number): string {
  return Array.from({ length: count }, () => r.pick(SENTENCES)(r)).join(' ');
}

function codeBlock(r: Random): string {
  const [a, b] = [r.pick(NOUNS), r.pick(NOUNS)];
  return [
    '```ts',
    `export function ${a}${capitalized(b)}(rows: ${capitalized(a)}Row[]): number {`,
    `  const open = rows.filter((row) => row.${b} !== null && row.status !== '${r.pick(ADJECTIVES)}');`,
    `  return open.reduce((sum, row) => sum + row.${b}, ${r.int(0, 9)});`,
    '}',
    '```',
  ].join('\n');
}

function table(r: Random): string {
  const columns = Array.from({ length: r.int(3, 9) }, () => capitalized(r.pick(NOUNS)));
  const row = (cells: string[]) => `| ${cells.join(' | ')} |`;
  return [
    row(columns),
    row(columns.map(() => '---')),
    ...Array.from({ length: r.int(2, 8) }, () => row(columns.map(() => String(r.int(0, 99999))))),
  ].join('\n');
}

function block(r: Random): string {
  const kind = r.weighted({ prose: 62, list: 12, heading: 10, code: 8, table: 5, odd: 3 });
  switch (kind) {
    case 'prose':
      return sentences(r, r.int(1, 5));
    case 'list':
      return Array.from({ length: r.int(2, 6) }, () => `- ${sentences(r, 1)}`).join('\n');
    case 'heading':
      return `## ${topic(r)}`;
    case 'code':
      return codeBlock(r);
    case 'table':
      return table(r);
    case 'odd':
      return r.pick([
        `${r.pick(EMOJI)} ${sentences(r, 1)} ${r.pick(EMOJI)}${r.pick(EMOJI)}`,
        `See \`${LONG_PATH}\` and ${LONG_WORD}.`,
        RTL_PARAGRAPH,
      ]);
  }
}

/** Every kind of awkward content in one text. */
export function mixedContent(r: Random): string {
  return [
    `# ${RTL_TITLE} ${EMOJI.join(' ')}`,
    RTL_PARAGRAPH,
    `${LONG_WORD.repeat(3)} and \`${LONG_PATH}\``,
    table(r),
    codeBlock(r),
    `\`\`\`\n${'one line that goes on and on; '.repeat(40)}\n\`\`\``,
    sentences(r, 4),
  ].join('\n\n');
}

export interface TextPool {
  /** Markdown of about this many characters. */
  markdown(r: Random, length: number): string;
  /** What a tool printed: lines without structure. */
  output(r: Random, length: number): string;
}

export function createTextPool(seed: number): TextPool {
  const r = random(seed, 'text-pool');
  const blocks = Array.from({ length: 2500 }, () => block(r));
  const lines = Array.from(
    { length: 4000 },
    (_, i) =>
      `${String(i + 1).padStart(5)}  ${r.pick(NOUNS)}/${r.pick(NOUNS)}.ts:${r.int(1, 900)}: ${r.pick(SENTENCES)(r)}`,
  );
  const cut = (from: string[], random: Random, length: number, separator: string) => {
    const parts: string[] = [];
    let size = 0;
    // A step that is no divisor of the pool's size reaches all of it.
    for (let at = random.int(0, from.length - 1); size < length; at = (at + 7) % from.length) {
      parts.push(from[at]!);
      size += from[at]!.length + separator.length;
    }
    return parts.join(separator);
  };
  return {
    markdown: (random, length) => cut(blocks, random, length, '\n\n'),
    output: (random, length) => cut(lines, random, length, '\n'),
  };
}
