/** Reads every registered input of the product owner (`product-owner-input-registry.ts`). */
import { currentDbHandle } from './db.js';
import { buildRedactionConfig, redactText } from './logs/log-redaction.js';
import { productInputs, type ProductInputContext } from './product-owner-input-registry.js';
import './product-inputs/signals.js';
import './product-inputs/security.js';
import './product-inputs/setup.js';
import './product-inputs/outreach.js';
import './product-inputs/billing-baseline.js';
import './product-inputs/goals.js';
import './product-inputs/earlier-epics.js';
import './product-inputs/support.js';
import './product-inputs/usage.js';
import './product-inputs/visitor-sources.js';
import './product-inputs/outreach-drafts.js';
import './product-inputs/pipeline.js';
import './product-inputs/backlog.js';
import './product-inputs/plans.js';
import './product-inputs/costs.js';
import './product-inputs/revenue.js';
import './product-inputs/billing-events.js';

/** Longest text of one input, in characters. */
export const PRODUCT_INPUT_MAX = 4_000;
export const UNREADABLE = 'Agent Hub could not read this now. Do not guess what it would say.';

export interface GatheredInput {
  key: string;
  title: string;
  text: string;
  unreadable: boolean;
}

const REDACTION = buildRedactionConfig({
  redactPatterns: [
    // An address that names a person.
    '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}',
    // A phone number: a plus sign, or groups in brackets.
    '(?:\\+\\d|\\(\\d{2,4}\\))[\\d ().-]{6,}\\d',
  ],
});

/** Text of the project that may hold what a stranger wrote. */
export function boundedInputText(text: string, max: number = PRODUCT_INPUT_MAX): string {
  const clean = redactText(text, REDACTION).value.trim();
  return clean.length <= max ? clean : `${clean.slice(0, max).trimEnd()}\n\n(cut here)`;
}

/** Never rejects: an input that fails is reported as unreadable and the others are read. */
export function gatherProductInputs(
  ctx: Omit<ProductInputContext, 'org'>,
): Promise<GatheredInput[]> {
  const full: ProductInputContext = { ...ctx, org: currentDbHandle() };
  return Promise.all(
    productInputs().map(async ({ key, title, read, render }): Promise<GatheredInput> => {
      try {
        const text = boundedInputText(render(await read(full), full));
        return { key, title, text, unreadable: false };
      } catch (err) {
        console.error(`[product-owner] input ${key} of ${ctx.project.id} could not be read:`, err);
        return { key, title, text: UNREADABLE, unreadable: true };
      }
    }),
  );
}
