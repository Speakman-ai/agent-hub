/** Nothing outside server/billing reads a Stripe key or sends anything to Stripe. */
import { readFileSync, readdirSync } from 'fs';
import path from 'path';
import { expect, it } from 'vitest';

it('has one place that holds Stripe keys and calls Stripe', () => {
  const users = readdirSync(import.meta.dirname, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
    .filter((f) => !/(^|[\\/])(node_modules|billing|preview-fixture)[\\/]/.test(f))
    .filter((f) =>
      /api\.stripe\.com|\bhubStripe\b|\breadStripeKeys\b|\baskStripe\b/.test(
        readFileSync(path.join(import.meta.dirname, f), 'utf8'),
      ),
    );
  expect(users, 'Use stripeFor (server/billing/stripe-connection.ts) or stripe-app-env.ts').toEqual(
    [],
  );
});
