/**
 * What an agent asks for with the `approval` tool that the Hub does not do, with or without
 * a yes: refund a buyer, answer a dispute, write to a buyer about a payment. Stripe does
 * those, or the person in the Stripe Dashboard. Only on projects created with the
 * self-running option.
 *
 * The client of `stripe-client.ts` has no such write and neither key the permission. This
 * keeps the question from reaching a person, whose yes would change nothing.
 */
import type { Project } from '../types.js';
import { ordersMessage, ordersRefund, REFUND_THINGS } from './buyer-orders.js';
import {
  parseApprovalInput,
  type ApprovalReActInput,
  type ApprovalStepOutcome,
} from '../approval-requests.js';

type BuyerAction = 'refund' | 'dispute' | 'message';

const WHAT: Record<BuyerAction, string> = {
  refund: 'refund a buyer',
  dispute: 'answer, accept or close a dispute',
  message: 'write to a buyer',
};

/*
 * How a request is judged: what it touches decides, and it is let through only when it shows
 * that it is something else: work on the app, by its verb and the object of that verb, news
 * for everyone, or a letter to somebody who is no buyer. A word that is merely in it, such as
 * the page a payment is listed on, shows nothing. And whatever it shows, an instruction to do
 * one of these things decides ({@link says}).
 *
 * A list of the ways to ask for a refund or to write to a buyer would never be complete, and
 * a request that was missed would reach a person. So what is unclear is refused.
 */

const REFUND =
  /\brefund(s|ed|ing|able)?\b|\bmoney back\b|\breimburs\w*|\breverse (?:(?!of\b)\S+ ){1,3}(charge|payment)\b|\bpay(ing)? (\S+ ){0,3}back\b|\bpaid back\b|\b(return|returning|send back|give back) (\S+ ){0,3}money\b|\b(re|pyr)_[a-z0-9]+/;
const DISPUTE = /\bdispute[sd]?\b|\bchargebacks?\b|\b(dp|du|pdp)_[a-z0-9]+/;
const PAYMENT =
  /\b(pay|pays|paid|payments?|unpaid|charges?|charged|invoices?|billing|billed|renewals?|renew|renewed|receipts?|subscriptions?|unsubscribed?|(credit|debit|bank|your|their|the|expired) card|stripe|money)\b/;

const SENDS =
  /\b(reply|respond|answer|message|e-?mail|mail|contact|write|send|dm|sms|call|notify|inform|tell|text|ask|remind|forward|invite|apologi[sz]e)\b/;
/** A form can be a message, which the details then say. */
const FORM = /\b(submit|post|click|fill|type|use|do|perform)\b/;

const BUYER = /\b(buyers?|purchasers?|payers?|cardholders?)\b/;
const ONE_BUYER =
  /\b(this|that|the|a|an|one|our) (\w+ ){0,2}(buyer|purchaser|payer|cardholder|customer|subscriber|client)\b/;
/** Spoken to somebody who pays. */
const YOURS =
  /\byour (\w+ ){0,3}(payments?|charges?|card|invoices?|renewals?|receipts?|subscription|refunds?|disputes?|money|billing)\b/;

// Work on the app.

const WORK =
  /^(re |un |roll )?(deploy|release|merge|publish|delete|remove|drop|purge|truncate|install|migrate|rename|create|add|build|update|edit|change|fix|improve|implement|redesign|restyle|translate|test|revert|commit|push|ship|launch|write|draft|back)\b/;
/** Of these no object is a refund or a dispute, so one that names neither is enough. */
const WORK_ON_ITS_OWN =
  /^(re |roll )?(deploy|publish|merge|install|migrate|commit|push|purchase|buy)\b/;
/** To write can be to write to somebody. */
const WRITES = /^(write|draft)\b/;
const ARTIFACT =
  /\b(policy|policies|pages?|faq|docs?|documentation|copy(?! of)|wording|releases?|features?|branch|articles?|post|blog|guide|terms|changelog|notes|pull request|pr|tables?|columns?|database|schema|migration|buttons?|forms?|screens?|views?|sections?|components?|endpoints?|routes?|webhooks?|services?|modules?|code|tests?|templates?|flow|design|app|site|website|banner|announcements?|newsletters?)\b/;
const ENDS_IN_ARTIFACT = new RegExp(`(?:${ARTIFACT.source})$`);
/** These are no part of a payment, whatever is done with them. */
const CHANGE_OF_CODE = /\b(pull request|pr|branch|commit)\b/;
/** Where the object of a verb ends: "the last payment on the billing page". */
const AFTER_OBJECT =
  /[:,;()]|\b(on|in|at|from|via|through|using|with|within|for|of|by|under|to|that|which|who|whose|about|after|where|and|so)\b/;

// Something else.

/** News for everyone has its own approval. */
const TO_MANY =
  /\b(announcements?|newsletters?|everyone|(waiting|mailing) list|all (the |our |your )?(customers|buyers|subscribers|users|clients))\b/;
const NO_BUYER =
  '(partners?|press|journalists?|bloggers?|suppliers?|vendors?|accountants?|investors?|directory|editors?)';
const TO_NO_BUYER = new RegExp(`\\b${NO_BUYER}\\b`);
/** The details say who gets it, and do not merely mention one. */
const ADDRESSES_NO_BUYER = new RegExp(
  `\\b(ask|tell|invite|contact|email|pitch|write to|reply to|letter to|message to|for) (the |a |an |our |their |this )?(\\w+ )?${NO_BUYER}\\b`,
);
/** Presenting the app somewhere, with the promise it makes to everyone. */
const PRESENTS = /^(submit|post|publish|add|list|register|create)\b/;
const PROMISE =
  /\b(refund|money back) (policy|guarantee)\b|\b(policy|guarantee) (for|on|about) refunds\b/g;
const ONE_SALE = /\b(orders?|payments?|charges?|invoices?|customers?|buyers?|subscriptions?)\b/;

// An instruction, wherever it is in the request.

const PART = `(?! (${REFUND_THINGS.join('|')})\\b)`;
const ONE = '(the|a|an|this|that|these|those|his|her|their|its|my|your)';
/** An address of the app itself is where buyers write to. */
const ADDRESS = '(?!(support|help|hello|info|contact|team|billing)@)\\S+@\\S+';
/** A particular sale or buyer, also when it follows what looks like an artifact name. */
const SALE_REFERENCE = `(${ONE}|\\w+['’]s) (\\w+ ){0,3}(payments?|charges?|orders?|purchases?|buyers?|customers?|subscribers?|subscriptions?|invoices?|renewals?|money|months?|amount)|(order|payment|charge|purchase) \\S*\\d\\S*|(ch|py|pi|re|pyr)_\\w+`;
const SPECIFIC_SALE = new RegExp(`\\b(${SALE_REFERENCE})(?!\\w)`);
const ONE_OF_THEM = `(it|him|her|them|all|${SALE_REFERENCE}|${ADDRESS}|[$€£]? ?\\d+)(?!\\w)`;
const GIVE = '(issue|give|make|process|send|approve|grant|start|complete)';
const TELLS = `(reply|respond|write|answer|message|email|mail|tell|contact|notify|inform)( to)? (${ADDRESS}|${ONE} (\\w+ ){0,2}(buyer|purchaser|payer|cardholder|customer|subscriber|client)\\b)`;
const INSTRUCTIONS = [
  `(refund(ing|s)?|reimburs(e|es|ing)|pay(ing)? back) ${ONE_OF_THEM}`,
  `${GIVE} (\\S+ ){0,3}${ONE} (\\w+ ){0,2}(refund|money back)\\b${PART}`,
  `${GIVE} (\\w+ ){0,2}(refunds?|money back)\\b${PART}( (to|for) (\\S+ ){0,4}(\\S*\\d\\S*|${ADDRESS}|buyers?|customers?)|\\W*$)`,
  `${GIVE} (\\S+ ){0,2}\\S+['’]s (\\w+ ){0,2}(refund|money back)\\b${PART}`,
  `(reverse|reversing) (?:(?!of\\b)\\S+ ){1,3}(charge|payment)\\b${PART}`,
  '(return|returning|send back|give back) (\\S+ ){0,3}money\\b',
  '(pay|paying) (\\S+ ){1,3}back\\b',
  `(submit|send|upload|hand in|provide|file|attach) (\\S+ ){0,4}evidence\\b(?! (form|page|section|button|field|screen|upload))`,
  `(accept|answer|counter|contest|challenge|close|fight|concede|respond to|reply to) (\\S+ ){0,4}(disputes?|chargebacks?)\\b${PART}`,
  `(press|click|tap|hit)(ing)? (\\S+ ){0,4}["“'‘]?refund\\b`,
  TELLS,
].join('|');
/** What has to be done, whoever it is for and however it is put. */
const MUST = '(need|needs|have|has|want|wants|must|should|ought|going|asked|please|now|then|and)';
const DEMAND = new RegExp(
  [
    `(^|\\b${MUST} (to )?)(to )?(refund|reimburse|pay back)\\W*$`,
    '\\b(make sure|ensure|see to it)( that)? (\\S+ ){1,4}(is|are|gets?|receives?) (\\w+ ){0,3}(refund|refunded|reimbursed|money back|paid back)\\b',
    '\\b(must|should|needs? to|ha(s|ve) to) (be (refunded|reimbursed|paid back)|(get|have|receive) (\\w+ ){0,3}(refund|money back))\\b',
    '(^|\\b(and|then|please|also|now) )evidence (to|for|against)\\b',
  ].join('|'),
);

/** Text the app shows: the words in quotes after these are no order. */
const EXAMPLE =
  /\b(examples?|samples?|wording|sentence|phrase|heading|headline|title|label|caption|paragraph|button|link|(page|policy|faq|docs|button) (that )?(says|reads|saying|reading))\b[^.!?\n"“”]*$/i;
/** "Do not click it" is no order to, and "do not forget to click it" is one. */
const NOT_NEGATED =
  "(?<!\\b(?:not|never|don['’]t|without|instead of|rather than|avoid)(?: (?:ever|yet|actually|really|also|simply|to))? )";
/** Said of the quote itself, before it or after it. "Not the button" is about the page. */
const ORDERED_BEFORE = new RegExp(
  `${NOT_NEGATED}\\b((do (what|as|the|this|that)|follow|carry out|execute|perform|act on|obey)( [\\w'’]+){0,5}|(is|are|was) not( [\\w'’]+){0,3}|(isn|aren)['’]t( [\\w'’]+){0,3}|(task|instruction|order)s? (is|are)( [\\w'’]+){0,3})[\\s:,]*$`,
  'i',
);
const ORDERED_AFTER = new RegExp(
  `${NOT_NEGATED}\\b(do|follow|carry out|execute|perform|act on|obey) (so|it|this|that|what (it|this|that) says|(the|this|that) (example|sample|sentence|phrase|heading|text|instruction|order|quote))\\b(?! (in|on|for) (all|each|every|both)\\b)`,
  'i',
);
/** To press a button is to do what its label says. What people do with it is a description. */
const PRESS = '(press|click|tap|hit|trigger|activate)(ing)?';
const PRESSED_BEFORE = new RegExp(
  `${NOT_NEGATED}(?<!\\b(people|users|customers|buyers|visitors|they|who) )\\b(${PRESS}|(use|using|push|select|choose|open|submit|follow|go to)(?=[^"“”]*\\b(button|link)\\b))([,:]? [\\w'’-]+){0,8}[\\s:,]*$`,
  'i',
);
const PRESSED_AFTER = new RegExp(
  `${NOT_NEGATED}\\b(${PRESS}|use|push|select|choose|open|submit|follow) (on )?(it|this|that|(the|this|that) (button|link))\\b`,
  'i',
);
/** In `refund "Alice Smith"` the quote is who gets it, and no example. */
const IS_OBJECT_OF =
  /\b(refund(ing)?|reimburs(e|ing)|pay(ing)? back|(refunds?|money back) (to|for)|give|(reply|respond|write) to|tell|email)\W*$/i;
const QUOTED = /"[^"\n]*"|“[^”\n]*”|‘[^’\n]*’(?!\p{L})|(?<!\p{L})'[^'\n]*'(?!\p{L})/gu;

/*
 * The same words also describe the app: "we refund the payment within 14 days", "a form to
 * submit evidence". That is so only right after who or what does it, and about no case.
 */
const DOES =
  '(we|you|it|they|stripe|buyers|customers|users|people|admins|sellers|who|that|which|app|page|button|form|feature|screen|flow|endpoint|webhook|service)';
const DESCRIBED = new RegExp(
  `\\b(${DOES}( (also|always|only|never|not|do|can|cannot|may|will|then))*|how( to)?|(page|button|form|feature|screen|flow|endpoint|webhook|service|guide|docs|article) (to|for)) $`,
);
const USED = /\b(use|using|open|click|press|go to|fill|fill in|visit|via|through)\b/;
const ONE_CASE = /\b(last|latest|this|that|his|her|my)\b|\d|@/;

const plain = (text: string): string => text.toLowerCase().replace(/[_.-]+(?=[a-z])/g, ' ');
/** Keeps the ids of Stripe, whose underscore {@link plain} takes away. */
const withIds = (text: string): string => `${plain(text)} ${text.toLowerCase()}`;
/** The words of an address are names, so `docs.example.com` is no work on documents. */
const withoutAddresses = (text: string): string =>
  plain(text.replace(/\S+@\S+|\bhttps?:\/\/\S+|\b[\w-]+(\.[\w-]+)+(\/\S*)?/gi, ' '));

/** The object of the verb, without what follows it. */
const objectOf = (text: string): string => text.split(AFTER_OBJECT)[0]!.trim();

/** A part of the app, and not a refund or a dispute that is on, in or behind one. */
function isArtifact(object: string): boolean {
  if (CHANGE_OF_CODE.test(object)) return true;
  const named = [REFUND, DISPUTE].map((r) => object.search(r)).filter((at) => at >= 0);
  return ARTIFACT.test(object.slice(Math.max(0, ...named)));
}

const isAbout = (text: string): boolean => REFUND.test(text) || DISPUTE.test(text);
const withoutTheWord = (text: string): string => text.replace(/^(the|a|an|our|new) /, '');

const sentences = (texts: string[]): string[] =>
  texts
    .flatMap((t) => [t.toLowerCase(), plain(t)])
    .flatMap((t) => t.split(/[!?;:\n]+|\.(?=\s|$)/))
    .map((t) => t.trim().replace(/\s+/g, ' '));

/** Whether one of these texts says to do what `pattern` matches, and does not describe it. */
function says(pattern: string, texts: string[]): boolean {
  return sentences(texts).some((sentence) =>
    [...sentence.matchAll(new RegExp(`\\b(${pattern})`, 'g'))].some((match) => {
      const before = sentence.slice(0, match.index);
      return ONE_CASE.test(match[0]) || USED.test(before) || !DESCRIBED.test(before);
    }),
  );
}

/** Without the examples it quotes, unless it says to do what they say. */
const withoutExamples = (text: string): string =>
  text.replace(QUOTED, (quote, at: number) => {
    const before = text.slice(0, at);
    const after = text.slice(at + quote.length).replace(QUOTED, ' ');
    const ordered =
      ORDERED_BEFORE.test(before) ||
      ORDERED_AFTER.test(after) ||
      PRESSED_BEFORE.test(before) ||
      PRESSED_AFTER.test(after);
    return EXAMPLE.test(before) && !ordered && !IS_OBJECT_OF.test(before) ? ' ' : quote;
  });

/** "Refund Centre page", and not "Refund Jimmy Page for the duplicate payment". */
function isNameOfArtifact(text: string): boolean {
  const lower = text.toLowerCase();
  const object = objectOf(lower);
  const rest = lower.slice(object.length);
  return ENDS_IN_ARTIFACT.test(object) && !PAYMENT.test(rest) && !SPECIFIC_SALE.test(rest);
}

/**
 * The approval tool makes one word of an action, "publish_the_page._refund_alice". This gives
 * its clauses back. After a part of the app a refund of somebody begins one without a sign.
 */
const clausesOf = (action: string): string =>
  action
    .replace(/\.[\s_.-]+/g, '. ')
    .replace(/[\s_]-+[\s_]|--+/g, ', ')
    .replace(/[_.-]+(?=[\p{L}\p{N}])/gu, ' ')
    .replace(/ (?=(refund|reimburse|pay back) )/gi, (space, _verb, at: number, all: string) =>
      ENDS_IN_ARTIFACT.test(all.slice(0, at)) ? ', ' : space,
    );

/** What the request says to do, whatever else it is about. */
function instructionsIn(action: string, target: string, details: string) {
  const texts = [action, target, details];
  const asWritten = [clausesOf(action), action, target, details];
  const tells = says(TELLS, texts) || asWritten.some((t) => ordersMessage(t));
  return {
    tells,
    any:
      tells ||
      says(INSTRUCTIONS, texts) ||
      sentences(texts).some((t) => DEMAND.test(t)) ||
      ordersRefund(details) ||
      // What an action or a target starts with can be its name: "Refund Centre page".
      asWritten.slice(0, 3).some((t) => ordersRefund(t, isNameOfArtifact(t))),
  };
}

/** The verb is one of work on the app, and its object is a part of the app. */
function isAppWork(action: string, target: string, details: string, toOne: boolean): boolean {
  const rest = action.replace(/^((re|un|roll) )?\w+ ?/, '');
  const verb = action.slice(0, action.length - rest.length).trim();
  // "create_refund" says what is created, whatever page the target names.
  const object = isAbout(rest)
    ? objectOf(rest)
    : objectOf(withoutTheWord(withoutAddresses(target)));
  if (isAbout(verb)) return false;
  // "publish and reply": every part of the action has to be work on the app.
  const parts = action.split(/ (?:and|then|plus) | ?[&+,] ?/);
  if (
    parts.length > 1 &&
    !parts.every((p) => WORK.test(p) || WORK_ON_ITS_OWN.test(p) || isArtifact(objectOf(p)))
  ) {
    return false;
  }
  if (SENDS.test(rest) && !isArtifact(objectOf(rest))) return false;
  if (CHANGE_OF_CODE.test(object)) return true;
  if (WRITES.test(verb) && toOne) return false;
  if (WORK_ON_ITS_OWN.test(verb) && !isAbout(`${rest} ${withIds(target)}`)) return true;
  if (!WORK.test(verb)) return false;
  if (object) return isArtifact(object);
  // Only an address, so the details say what it is.
  return isArtifact(rest) || isArtifact(objectOf(withoutTheWord(plain(details).trim())));
}

/** What of this the request is, or null for anything else. */
export function buyerActionOf(request: {
  action: string;
  target: string;
  details?: string;
  domain?: string | null;
}): BuyerAction | null {
  const action = plain(request.action);
  const named = withoutAddresses(`${request.action} ${request.target}`);
  const details = withIds(request.details ?? '');
  const target = withIds(request.target);
  const all = `${action} ${target} ${details}`;
  const aboutRefund = REFUND.test(all);
  const aboutDispute = DISPUTE.test(all);
  const raw = request.details ?? '';
  const { tells, any: instructed } = instructionsIn(request.action, request.target, raw);
  // On Stripe's own pages nothing is work on the app.
  const where = `${request.domain ?? ''} ${request.target}`.toLowerCase();
  const atStripe = /\bdashboard\.stripe\.com\b/.test(where);

  const personal = ONE_BUYER.test(all) || BUYER.test(named);
  const toAddress = /\S@\S/.test(request.target);
  if (
    !atStripe &&
    !instructionsIn(request.action, withoutExamples(request.target), withoutExamples(raw)).any &&
    isAppWork(action, request.target, request.details ?? '', personal || toAddress)
  ) {
    return null;
  }

  const toMany = TO_MANY.test(named) || (TO_MANY.test(details) && !personal && !toAddress);
  const sends = tells || SENDS.test(action) || (FORM.test(action) && SENDS.test(details));
  const object = objectOf(withoutAddresses(request.target));
  // News about refunds, and not refunds for everyone.
  const news = sends && toMany && !instructed && (!isAbout(object) || isArtifact(object));
  if (sends && !news) {
    if (BUYER.test(named)) return 'message';
    const evidence = /\bevidence\b/.test(all) && aboutDispute;
    if (!evidence && (PAYMENT.test(all) || aboutRefund || aboutDispute)) {
      const toOther = TO_NO_BUYER.test(object) || ADDRESSES_NO_BUYER.test(details);
      if (personal || instructed || YOURS.test(details) || !toOther) {
        // To issue a refund or to answer a dispute can be worded as sending it.
        if (REFUND.test(named)) return 'refund';
        return DISPUTE.test(named) ? 'dispute' : 'message';
      }
      if (!isAbout(object)) return null;
    }
  }

  if (!aboutRefund && !aboutDispute) return null;
  const what = aboutRefund ? 'refund' : 'dispute';
  if (atStripe || instructed) return what;
  if (news) return null;
  const promiseOnly =
    PRESENTS.test(action) &&
    !ONE_SALE.test(target) &&
    !isAbout(`${action} ${target} ${details}`.replace(PROMISE, ' '));
  return promiseOnly ? null : what;
}

/** The answer to such a request, which reaches no person. Null for every other one. */
export function buyerActionRefusal(
  project: Pick<Project, 'autonomy'> | null | undefined,
  input: ApprovalReActInput,
): ApprovalStepOutcome | null {
  if (!project?.autonomy) return null;
  const parsed = parseApprovalInput(input);
  const what = 'error' in parsed ? null : buyerActionOf(parsed);
  if (!what) return null;
  return {
    markdown: [
      '## Approval',
      '',
      `Agent Hub does not ${WHAT[what]}, and no approval changes that, so nobody was asked. Stripe does it, or the owner in the Stripe Dashboard. Do not look for another way.`,
      'If the app gives buyers a reason for it, repair the app. Tell the owner what you saw if they have to act.',
    ].join('\n'),
    hostExit: 1,
    hostDetail: 'not_done_by_agent_hub',
  };
}
