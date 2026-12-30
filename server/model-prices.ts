/**
 * List prices of models whose CLI reports tokens but not always a cost, in USD
 * per million tokens. Used only to estimate; a cost the engine reports wins.
 *
 * Claude Code is absent because its CLI prices every result itself, and Muse
 * because its CLI reports no tokens. A model missing here is counted as
 * unpriced, never as free.
 *
 * Standard-speed, short-context rates. The engines report tokens per run, not
 * per request, so the higher long-context rate cannot be told apart and a run
 * with very long prompts is estimated low.
 *
 * Sources: https://developers.openai.com/api/docs/pricing
 *          https://docs.x.ai/developers/pricing
 */
export interface ModelPrice {
  input: number;
  cachedInput: number;
  cacheWrite: number;
  output: number;
}

const price = (
  input: number,
  cachedInput: number,
  cacheWrite: number,
  output: number,
): ModelPrice => ({ input, cachedInput, cacheWrite, output });

const MODEL_PRICES: Readonly<Record<string, ModelPrice>> = {
  'gpt-6.3-astra': price(8, 0.4, 10, 40),
  'gpt-6.2-astra': price(8, 0.4, 10, 40),
  'gpt-6.2-sol': price(2, 0.1, 2.5, 10),
  'gpt-6.1-sol': price(2, 0.1, 2.5, 10),
  'gpt-6.1-terra': price(1, 0.05, 1.25, 5),
  'gpt-6-astra': price(10, 1, 12.5, 50),
  'gpt-6-sol': price(2, 0.2, 2.5, 10),
  'gpt-6-luna': price(0.1, 0.01, 0.125, 0.5),
  'gpt-5.6-sol': price(5, 0.5, 6.25, 30),
  'gpt-5.6-terra': price(2, 0.2, 2.5, 12),
  'gpt-5.6-luna': price(0.2, 0.02, 0.25, 1.2),
  // xAI lists no cache-write rate; those tokens are ordinary input.
  'grok-4.7': price(2, 0.5, 2, 6),
  'grok-4.7-build-fast': price(4, 1, 4, 12),
  'grok-4.6': price(2, 0.5, 2, 6),
  'grok-4.5': price(2, 0.3, 2, 6),

  // Cursor's own ids, at the per-token rates Cursor charges for use beyond a
  // plan's included pool. Not a share of the subscription fee, and not xAI's API
  // price (cached Grok 4.5 input differs). Effort (`-high`) does not change the
  // rate, Fast does. No cache-write rate is listed; those tokens are ordinary
  // input. Read 2026-12-30:
  // https://cursor.com/docs/models-and-pricing (redirects to docs.grok.com)
  'grok-4.7-high': price(2, 0.5, 2, 6),
  'grok-4.7-high-fast': price(4, 1, 4, 12),
  'cursor-grok-4.6-high': price(2, 0.5, 2, 6),
  'cursor-grok-4.5-high': price(2, 0.5, 2, 6),
  // The Fast rate. Standard is 0.5 / 0.2 / 2.5, but Cursor says its CLI bills
  // `--model composer-2.5` as Fast and has announced no fix (read 2026-12-30):
  // https://forum.cursor.com/t/cli-model-returning-empty-list/164664
  'composer-2.5': price(3, 0.5, 3, 15),
};

export function modelPrice(model: string | null | undefined): ModelPrice | null {
  return model && Object.hasOwn(MODEL_PRICES, model) ? MODEL_PRICES[model]! : null;
}

/** Token counts of a run in separate buckets: `input` excludes both cache buckets. */
export interface PricedTokens {
  input: number;
  cachedInput: number;
  cacheWrite: number;
  output: number;
}

export function estimateCostUsd(
  model: string | null | undefined,
  tokens: PricedTokens,
): number | null {
  const p = modelPrice(model);
  if (!p) return null;
  return (
    (tokens.input * p.input +
      tokens.cachedInput * p.cachedInput +
      tokens.cacheWrite * p.cacheWrite +
      tokens.output * p.output) /
    1_000_000
  );
}

const HIGHEST_PRICE: ModelPrice = Object.values(MODEL_PRICES).reduce((a, b) => ({
  input: Math.max(a.input, b.input),
  cachedInput: Math.max(a.cachedInput, b.cachedInput),
  cacheWrite: Math.max(a.cacheWrite, b.cacheWrite),
  output: Math.max(a.output, b.output),
}));

/**
 * The most these tokens can have cost, for limits rather than for reporting: a
 * model without a list price is valued at the highest rates in the table, and
 * input not split into its buckets at the dearest of them.
 */
export function ceilingCostUsd(
  model: string | null | undefined,
  tokens: PricedTokens & { split: boolean },
): number {
  const p = modelPrice(model) ?? HIGHEST_PRICE;
  const inputRate = tokens.split ? p.input : Math.max(p.input, p.cachedInput, p.cacheWrite);
  return (
    (tokens.input * inputRate +
      tokens.cachedInput * p.cachedInput +
      tokens.cacheWrite * p.cacheWrite +
      tokens.output * p.output) /
    1_000_000
  );
}
