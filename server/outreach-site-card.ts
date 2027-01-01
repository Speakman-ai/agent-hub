/** The card for what the live site lacks of the outreach baseline (`site-check-card.ts`). */
import { outreachTitle } from './outreach-baseline.js';
import type { OutreachItemId } from './outreach-site-store.js';
import type { CheckCardKind } from './site-check-card.js';

export const OUTREACH_CARD_SOURCE = 'outreach_check';
export const OUTREACH_CARD: CheckCardKind = {
  source: OUTREACH_CARD_SOURCE,
  title: 'Live site check: what people and search engines do not find',
  labels: 'outreach,live-site',
  author: 'Agent Hub outreach',
  intro: (origin) =>
    `Agent Hub looked at ${origin} after a production deploy, as a visitor who is not signed in.`,
  titleOf: (item) => outreachTitle(item as OutreachItemId),
  what: 'check of the live site',
  after: 'deploy',
};
