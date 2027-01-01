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
 * How a request is judged: what it touches decides, and only what is plainly something else
 * is let through. A list of the ways to ask for a refund or to write to a buyer would never
 * be complete, and a request that was missed would reach a person.
 */

const REFUND =
  /\brefund(s|ed|ing|able)?\b|\bmoney back\b|\breimburs\w*|\breverse (the|a|this|that|their) (charge|payment)\b|\b(re|pyr)_[a-z0-9]+/;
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

// What is plainly something else.

/** Verbs of work on the app and of other kinds of approval. */
const OTHER_WORK =
  /\b(deploy|release|merge|publish|delete|remove|drop|purge|truncate|purchase|buy|order|install|migrate|rename)\b/;
const THE_APP =
  /\b(policy|policies|page|pages|faq|docs?|documentation|copy|wording|release|feature|deploy|branch|article|pull request|table|column)\b/;
/** News for everyone has its own approval. */
const TO_MANY =
  /\b(announcements?|newsletters?|everyone|(waiting|mailing) list|all (the |our |your )?(customers|buyers|subscribers|users|clients))\b/;
const DESCRIBES = /\b(policy|policies|guarantee|feature|faq|docs|documentation|pull request)\b/;
const NOT_A_BUYER =
  /\b(partners?|press|journalists?|bloggers?|suppliers?|vendors?|accountants?|investors?|directory|editors?)\b/;
/** Said of one payment, whatever the rest of the details speaks of. */
const DO_IT =
  /\brefund(ing)? (it|him|her|them|this|that|the|their|his|last|order|payment|charge|[$€£]?\d)|\b(issue|give|make|process|send|approve|grant|start)\b.{0,30}\b(refund|money back)\b|\b(evidence|answer|respond|response|reply|accept|counter|contest|challenge|close)\b.{0,40}\b(disputes?|chargebacks?)\b/;

const plain = (text: string): string => text.toLowerCase().replace(/[_.-]+(?=[a-z])/g, ' ');
/** Keeps the ids of Stripe, whose underscore {@link plain} takes away. */
const withIds = (text: string): string => `${plain(text)} ${text.toLowerCase()}`;
/** The words of an address are names, so `docs.example.com` is no work on documents. */
const withoutAddresses = (text: string): string =>
  plain(text.replace(/\S+@\S+|\bhttps?:\/\/\S+|\b[\w-]+(\.[\w-]+)+(\/\S*)?/gi, ' '));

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

  const personal = ONE_BUYER.test(all) || BUYER.test(named);
  const toMany = TO_MANY.test(named) || (TO_MANY.test(details) && !personal);
  const sends = SENDS.test(action) || (FORM.test(action) && SENDS.test(details));
  if (sends && !toMany) {
    if (BUYER.test(named)) return 'message';
    const evidence = /\bevidence\b/.test(all) && aboutDispute;
    if (!evidence && (PAYMENT.test(all) || aboutRefund || aboutDispute)) {
      const elsewhere =
        THE_APP.test(named) || DESCRIBES.test(details) || NOT_A_BUYER.test(`${named} ${details}`);
      if (personal || YOURS.test(details) || !elsewhere) {
        // To issue a refund or to answer a dispute can be worded as sending it.
        if (REFUND.test(named)) return 'refund';
        return DISPUTE.test(named) ? 'dispute' : 'message';
      }
    }
  }

  if (!aboutRefund && !aboutDispute) return null;
  const what = aboutRefund ? 'refund' : 'dispute';
  // On Stripe's own pages nothing is work on the app.
  const where = `${request.domain ?? ''} ${request.target}`.toLowerCase();
  if (/\bdashboard\.stripe\.com\b/.test(where)) return what;
  if (OTHER_WORK.test(action) || THE_APP.test(named) || toMany) return null;
  return DESCRIBES.test(details) && !DO_IT.test(details) ? null : what;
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
