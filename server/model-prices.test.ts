import { describe, expect, it } from 'vitest';
import { CURSOR_AGENT_HUB_MODEL_ALLOWLIST } from './cursor-agent-allowlist.js';
import { ceilingCostUsd, estimateCostUsd, modelPrice } from './model-prices.js';

/** Offered Cursor models Cursor publishes no price for. Say here what you looked for. */
const CURSOR_MODELS_WITHOUT_PUBLISHED_PRICE: readonly string[] = [];

const MILLION_EACH = {
  input: 1_000_000,
  cachedInput: 1_000_000,
  cacheWrite: 1_000_000,
  output: 1_000_000,
};

describe('Cursor model prices', () => {
  it.each(CURSOR_AGENT_HUB_MODEL_ALLOWLIST)('%s has a price or is marked as having none', (id) => {
    const marked = CURSOR_MODELS_WITHOUT_PUBLISHED_PRICE.includes(id);
    expect(
      modelPrice(id) !== null,
      `Add ${id} to MODEL_PRICES from Cursor's pricing page, or to CURSOR_MODELS_WITHOUT_PUBLISHED_PRICE, not both.`,
    ).toBe(!marked);
  });

  it('charges the Fast variant its own rate', () => {
    expect(estimateCostUsd('grok-4.7-high', MILLION_EACH)).toBeCloseTo(2 + 0.5 + 2 + 6);
    expect(estimateCostUsd('grok-4.7-high-fast', MILLION_EACH)).toBeCloseTo(4 + 1 + 4 + 12);
  });

  it("uses Cursor's cached rate for Grok 4.5, not xAI's", () => {
    expect(modelPrice('cursor-grok-4.5-high')?.cachedInput).toBe(0.5);
    expect(modelPrice('grok-4.5')?.cachedInput).toBe(0.3);
  });

  it('values Composer 2.5 at the Fast rate its CLI runs are billed at', () => {
    expect(modelPrice('composer-2.5')).toEqual({
      input: 3,
      cachedInput: 0.5,
      cacheWrite: 3,
      output: 15,
    });
  });
});

describe('a model without a price', () => {
  it('matches ids exactly, so a variant never borrows a price', () => {
    for (const id of ['composer-2.5-fast', 'grok-4.7-low', 'GROK-4.7-HIGH', '', null]) {
      expect(estimateCostUsd(id, MILLION_EACH)).toBeNull();
    }
  });

  it('is still valued at the highest rates for the spend cap', () => {
    const usd = ceilingCostUsd('unlisted-model', { ...MILLION_EACH, split: true });
    expect(usd).toBeCloseTo(10 + 1 + 12.5 + 50);
    expect(ceilingCostUsd('grok-4.7-high', { ...MILLION_EACH, split: true })).toBeLessThan(usd);
  });
});
