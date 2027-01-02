/**
 * Whether a text orders a refund for somebody, or a message to somebody.
 *
 * Names are an open set, and many are also words: Will, May, Per, Page. So nothing here looks
 * for a name. After "refund" a text has to go on with a word listed here, which makes of it a
 * part of the app, a condition or what holds for everyone. Whatever else follows is somebody,
 * in any spelling. A word missing from these lists refuses a harmless request; it never lets
 * an order pass.
 */

const words = (list: string): string[] => list.trim().split(/\s+/);
const setOf = (...lists: string[]): ReadonlySet<string> => new Set(lists.flatMap(words));

/** What makes of "refund" the first word of a thing: "refund policy". */
export const REFUND_THINGS = words(`
  request requests policy policies page pages button buttons form forms feature features flow
  flows guarantee guarantees promise promises screen screens link links section sections table
  tables list lists docs documentation endpoint endpoints webhook webhooks template templates
  copy wording faq faqs terms conditions rules details info information text texts period
  periods window windows rate rates process processes processing option options status statuses
  history email emails reason reasons handling support logic code deadline deadlines timing
  time times timeline timelines eligibility amount amounts total totals fee fees confirmation
  confirmations notice notices notification notifications reminder reminders message messages
  banner banners label labels icon icons count counts data record records event events report
  reports example examples scenario scenarios case cases instructions explanation explanations
  description descriptions calculation calculations limit limits test tests api ui modal modals
  dialog dialogs tab tabs column columns field fields type types questions answers language
  clause clauses summary guide guides article articles announcement announcements changes
  update updates step steps`);
const THINGS = new Set(REFUND_THINGS);
/** Of these a thing only when the text goes on as one: "refund page smith" is somebody. */
const THING_OR_NAME = setOf('page case reason link');
const MORE_THINGS = setOf(`
  layout explained content contents title header footer launch app site website blog post branch
  release releases design component components module service view views route routes team
  glossary dictionary menu word database disk server log logs inbox`);

/** After "refund" these begin a condition, or say something of the refund. */
const GOES_ON = setOf(`
  is are was were and within after from of with without when if unless because while until once
  before during minus except excluding including see via through where how than that which up whether`);
const SKIPPED = setOf('now only just also not both always never then still already');
/** Words that go on too, and are first names as well. What follows them decides. */
const GOES_ON_OR_NAME = setOf('per an a the or no to for in on by as at has have');
const MAY = setOf('can may will');
const DOES = setOf(`
  be been take takes taking arrive arrives come comes go goes show shows shown appear appears
  reach reaches need needs depend depends get gets work works follow follows vary varies differ
  differs happen happens start starts stop stops end ends cover covers include includes apply
  applies wait waits fail fails land lands return returns use uses cost costs help helps change
  stay stays open opens opened move moves moved say says list listed load loads look looks
  explain explains exclude excludes expire expires require requires updated added fixed renamed
  removed rewritten shortened translated improved redesigned made paid sent issued processed
  available possible allowed visible easier faster clearer usually normally typically generally
  automatically immediately quickly directly manually partially fully often soon no longer not
  be never always only also now then still have has`);

/** What holds for everyone, or for no one buyer. */
const EVERYONE = setOf(`
  you them it him her anyone anybody everyone everybody someone somebody people customer
  customers buyer buyers purchasers payers cardholders subscriber subscribers user users client
  clients member members visitors shoppers owner owners admin admins sellers others`);
const SOLD = setOf(`
  payment payments charge charges order orders purchase purchases plan plans subscription
  subscriptions renewal renewals invoice invoices card cards goods item items product products
  service services download downloads booking bookings ticket tickets course courses licence
  licences license licenses voucher vouchers trial trials trips returns cancellations month months year years
  week weeks day days hour hours minutes time price prices money cost costs amount amounts fee
  fees tax taxes vat shipping difference balance remainder rest account bank credit credits
  currency euros dollars method`);
const IN_GENERAL = setOf(`
  disputes privacy contact billing return full part half all any every each everything anything nothing request demand approval
  progress checkout questions exchange exchanges replacement replacements stripe mail email
  phone hand default design law longer later more agreed promised described usual store
  original sales cancellation cancelled canceled weekends holidays mistake`);
const DETERMINERS = setOf('a an the our your their its new each every any some');
/** One sale or buyer, whatever it is called. */
const PARTICULAR = setOf('last latest this that his my');
const ENDS_PHRASE = setOf(`
  on in at from via through using with within for of by under to that which who whose about after
  where and so if when because as since until once unless without is are was were has have will
  can may now then today tomorrow before during into but or instead`);

const LEADS = setOf(`
  also next afterwards finally first second third later just kindly then please and to can could
  would will you do let's lets go ahead now`);
const MUST = setOf(
  'need needs have has want wants must should ought going asked please now then and',
);
const TO_AFTER = new Set([...MUST, ...words('sure remember forget time')]);
const BEFORE_VERB = setOf(`
  to we you i they he she it who stripe can will may must should shall could would cannot never
  not always only also or automatically manually immediately please we'll i'll you'll they'll
  we'd don't won't can't lets let's`);

const REFUNDS = setOf('refund refunding reimburse reimbursing payback payingback compensate');
const NEVER_A_NOUN = setOf('refunding reimburse reimbursing payback payingback compensate');
const GIVES = setOf('give issue send grant process approve');
const GETS = setOf('gets receives needs wants deserves due owed');
const HOW_MUCH = setOf(`
  a an the full partial some any no automatic quick fast new their his her your every each`);
const ASKS_TO_TELL = setOf('tell email');
const ASKS_TO_WRITE = setOf('reply respond write');
const NOT_A_BUYER = setOf(`
  us me how why what whether when if more apart partner partners press journalist journalists
  blogger bloggers supplier suppliers vendor vendors accountant accountants investor investors
  editor editors directory staff support clicks errors`);

/*
 * Punctuation inside a sentence stays in it as a mark. After one a new order can start, and a
 * phrase ends at one. But it does not part a verb from what follows: "Refund (Alice Smith)".
 */
const COMMA = ',';
const MARK = '(';
const isMark = (word: string | undefined): boolean => word === COMMA || word === MARK;

interface Sentence {
  /** In small letters, with the marks. */
  words: string[];
  /** The same as written. */
  written: string[];
}

const TOKEN =
  /([\p{L}\p{N}$€£][\p{L}\p{N}@._'%-]*)|([,/])|[:()[\]"“”‘+\u2013\u2014]|(?<!\S)(?:'|-+(?=\s))/gu;

function sentencesOf(text: string): Sentence[] {
  return (
    text
      .replace(/’/g, "'")
      .replace(/\bhttps?:\/\/\S+|(?<!\S)\/\S+/gi, ' ')
      .replace(/\bpay(ing)? back\b/gi, 'pay$1back')
      .replace(/\bmoney back\b/gi, 'moneyback')
      // A line can break, or trail off, between a verb and its object.
      .replace(/\n|…|\.{2,}/g, ' ( ')
      .split(/[!?;]|\.(?=\s|$)/)
      .map((part) => {
        const written = [...part.matchAll(TOKEN)]
          .map(([, word, comma]) => (word ? word.replace(/[.'-]+$/, '') : comma ? COMMA : MARK))
          .filter((w, i, all) => !(isMark(w) && isMark(all[i - 1])));
        return { written, words: written.map((w) => w.toLowerCase()) };
      })
  );
}

/** Without the marks it starts with. */
function fromWord(rest: string[]): string[] {
  const start = rest.findIndex((w) => !isMark(w));
  return start < 0 ? [] : rest.slice(start);
}

const isThing = (word: string | undefined): boolean =>
  !!word && (THINGS.has(word) || MORE_THINGS.has(word));

/** The words up to where the object ends. */
function phraseOf(from: string[]): string[] {
  const rest = fromWord(from);
  const end = rest.findIndex((w) => ENDS_PHRASE.has(w) || isMark(w));
  return end < 0 ? rest : rest.slice(0, end);
}

/** Everyone, a kind of thing sold or a part of the app, and not somebody or one sale. */
function isGeneral(rest: string[]): boolean {
  const phrase = phraseOf(rest);
  if (phrase.some((w) => PARTICULAR.has(w) || w.endsWith("'s") || w.includes('@'))) return false;
  if (phrase.some((w, i) => /\d/.test(w) && SOLD.has(phrase[i - 1] ?? '') && !/%$/.test(w))) {
    return false;
  }
  const isKind = (w = ''): boolean =>
    EVERYONE.has(w) || SOLD.has(w) || IN_GENERAL.has(w) || /%$/.test(w);
  // "Annual plans" are many. One word that is also a surname needs a start: "doris day".
  const startsSo = isKind(phrase[0]) || DETERMINERS.has(phrase[0] ?? '');
  if (phrase.some((w) => isKind(w) && (startsSo || w.endsWith('s') || w === 'people'))) return true;
  return isThing(phrase.at(-1)) && (phrase.length === 1 || DETERMINERS.has(phrase[0]!));
}

/** Whether "can", "may" or "will" is the verb: "may take 5 days", and not "May Jones". */
const isVerb = (rest: string[]): boolean => MAY.has(rest[0] ?? '') && DOES.has(rest[1] ?? '');

/** Whether the refund is a noun here, or its condition follows. `rest` is what follows it. */
function goesOnHarmless(from: string[]): boolean {
  const rest = fromWord(from);
  const [first, next] = rest;
  const second = isMark(next) ? undefined : next;
  if (first === undefined) return true;
  if (THING_OR_NAME.has(first)) {
    return (
      second === undefined ||
      isThing(second) ||
      GOES_ON.has(second) ||
      SKIPPED.has(second) ||
      DOES.has(second) ||
      isVerb(rest.slice(1)) ||
      (GOES_ON_OR_NAME.has(second) && goesOnHarmless(rest.slice(1)))
    );
  }
  if (THINGS.has(first) || GOES_ON.has(first)) return true;
  if (MAY.has(first)) return isVerb(rest);
  if (SKIPPED.has(first)) return goesOnHarmless(rest.slice(1));
  if (first === 'has' || first === 'have')
    return DETERMINERS.has(second ?? '') || DOES.has(second ?? '');
  // "Refund the customer" is an order, and "the refund a customer gets" has no such start.
  if (first === 'the' || first === 'a') return false;
  if (GOES_ON_OR_NAME.has(first)) return isGeneral(rest.slice(1));
  return DOES.has(first);
}

/** Whether what stands at `at` is told to be done, by where the clause starts or by "must". */
function isOrderedAt(all: string[], at: number): boolean {
  const before = all.slice(Math.max(all.lastIndexOf(COMMA, at), all.lastIndexOf(MARK, at)) + 1, at);
  const previous = before.at(-1) ?? '';
  return (
    before.every((w) => LEADS.has(w) || /ly$/.test(w) || /^\d+$/.test(w)) ||
    MUST.has(previous) ||
    (previous === 'to' && TO_AFTER.has(before.at(-2) ?? ''))
  );
}

const isDoneAt = (all: string[], at: number): boolean =>
  isOrderedAt(all, at) || BEFORE_VERB.has(all[at - 1] ?? '');

/** "Refund alice smith", "we will refund alice smith", "a refund for Alice Smith". */
function refundsAt({ words: all, written }: Sentence, at: number): boolean {
  const rest = all.slice(at + 1);
  if (isOrderedAt(all, at)) {
    // "Reimburse page smith": there is no reimburse page.
    if (NEVER_A_NOUN.has(all[at]!) && isThing(fromWord(rest)[0])) return true;
    // A list: "Sections: refund, disputes, taxes".
    const isListed = rest[0] === COMMA && !DETERMINERS.has(rest[1] ?? '') && isGeneral(rest);
    return !goesOnHarmless(rest) && !isListed;
  }
  if (NEVER_A_NOUN.has(all[at]!) || BEFORE_VERB.has(all[at - 1] ?? '')) {
    return !goesOnHarmless(rest) && !isGeneral(rest);
  }
  // A noun in the middle of a sentence. What it is for can be anything, so here a capital helps.
  const named = /^\p{Lu}\p{Ll}/u.test(fromWord(written.slice(at + 2))[0] ?? '');
  return (rest[0] === 'to' || rest[0] === 'for') && named && !isGeneral(rest.slice(1));
}

const isRefund = (word: string): boolean => /^(refunds?|moneyback)$/.test(word);

/** "Give alice smith a refund", "issue refund to alice smith". */
function givesAt(all: string[], at: number): boolean {
  if (!isDoneAt(all, at)) return false;
  const refund = all.findIndex((w, i) => i > at && i <= at + 6 && isRefund(w));
  if (refund < 0 || isThing(all[refund + 1])) return false;
  const receiver = all.slice(at + 1, refund).filter((w) => !HOW_MUCH.has(w) && w !== MARK);
  // "Give: on hansen a refund": after the verb such a word is a name, or says for whom.
  if (receiver.length > 1 && ENDS_PHRASE.has(receiver[0]!)) receiver.shift();
  // "Send an email about a refund" gives none.
  if (receiver.length && phraseOf(receiver).length === receiver.length) return !isGeneral(receiver);
  if (MAY.has(receiver[0] ?? '')) return true;
  if (receiver.length) return false;
  const after = all.slice(refund + 1);
  // "Issue refund (alice smith)" says for whom without a word between.
  if (after[0] === MARK) return !goesOnHarmless(after) && !isGeneral(after);
  const [first] = fromWord(after);
  return (first === 'to' || first === 'for') && !isGeneral(fromWord(after).slice(1));
}

/** "Alice smith gets a refund". */
function getsAt(all: string[], at: number): boolean {
  const refund = all.findIndex((w, i) => i > at && i <= at + 3 && isRefund(w));
  if (refund < 0 || isThing(all[refund + 1])) return false;
  // "(Alice smith) gets a refund": a mark can also stand after the name.
  const parts = all
    .slice(0, at)
    .join(' ')
    .split(/ ?[,(] ?/);
  const subject = parts.filter((p) => p !== '').at(-1) ?? '';
  const who = subject.split(' ').filter((w) => w && (!LEADS.has(w) || MAY.has(w)));
  while (who.length && ['is', 'are', 'still', 'now'].includes(who.at(-1)!)) who.pop();
  return (
    who.length > 0 &&
    who.length <= 3 &&
    !isGeneral(who) &&
    !who.some((w) => DETERMINERS.has(w) || /^(who|whoever|which|that|nobody|he|she|this)$/.test(w))
  );
}

/** Whether it says to refund somebody. `clauseIsName` tells of a first clause that is a name. */
export function ordersRefund(text: string, clauseIsName = false): boolean {
  return sentencesOf(text).some((sentence, n) =>
    sentence.words.some(
      (word, at) =>
        (REFUNDS.has(word) && !(clauseIsName && n === 0 && at === 0) && refundsAt(sentence, at)) ||
        (GIVES.has(word) && givesAt(sentence.words, at)) ||
        (GETS.has(word) && getsAt(sentence.words, at)),
    ),
  );
}

/** Whether it says to write to somebody: "then reply to alice smith". */
export function ordersMessage(text: string): boolean {
  return sentencesOf(text).some(({ words: all }) =>
    all.some((word, at) => {
      const writes = ASKS_TO_WRITE.has(word) && fromWord(all.slice(at + 1))[0] === 'to';
      if (!writes && !ASKS_TO_TELL.has(word)) return false;
      if (!isOrderedAt(all, at) && all[at - 1] !== 'to') return false;
      const after = fromWord(all.slice(at + 1));
      const rest = fromWord(writes ? after.slice(1) : after);
      const [first] = rest;
      // An address is judged where the addresses of the app are known.
      if (!first || first.includes('@')) return false;
      if (MAY.has(first)) return !isVerb(rest);
      if (ENDS_PHRASE.has(first) || isThing(first)) return false;
      return !phraseOf(rest).some((w) => NOT_A_BUYER.has(w)) && !isGeneral(rest);
    }),
  );
}
