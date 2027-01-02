import { describe, expect, it } from 'vitest';
import {
  billingRequestNote,
  connectSteps,
  connectionBadge,
  managedPaymentsNote,
  unconfirmedWritesNote,
  type StripeConnectionWire,
  type StripeRefused,
} from './billingConnection.js';
import { billingConnectionExample, stripeConnectionExample } from './billingConnection.testkit.js';

describe('the badge of a Stripe connection', () => {
  const off = (expected: boolean) =>
    stripeConnectionExample({ managedPayments: { expected, state: 'off', from: 'stripe', at: 1 } });

  it('is healthy only while the keys work and checkouts use Managed Payments', () => {
    expect(connectionBadge(null)).toEqual({ label: 'Not connected', tone: 'none' });
    expect(connectionBadge(stripeConnectionExample())).toEqual({ label: 'Connected', tone: 'ok' });
    expect(connectionBadge(stripeConnectionExample({ state: 'broken' })).tone).toBe('error');
    expect(connectionBadge(off(true))).toEqual({
      label: 'Managed Payments off',
      tone: 'error',
    });
    // Somebody chose ordinary Checkout for the sandbox, and a checkout used it.
    expect(connectionBadge(off(false))).toEqual({ label: 'Connected', tone: 'ok' });
    expect(managedPaymentsNote(off(false).managedPayments)).toContain('ordinary Stripe Checkout');
  });
});

describe('what the app reports that Stripe refuses it', () => {
  const reported = (what: StripeRefused, over: Partial<StripeConnectionWire> = {}) =>
    stripeConnectionExample({ refusals: [{ what, since: 1, lastAt: 2 }], ...over });
  const off = { managedPayments: { expected: true, state: 'off', from: 'stripe', at: 1 } } as const;

  it('has a badge of its own only while nothing is known that says more', () => {
    expect(connectionBadge(reported('checkout')).label).toBe('Checkouts refused');
    expect(connectionBadge(reported('checkout', off)).label).toBe('Managed Payments off');
    expect(connectionBadge(reported('portal_permission')).label).toBe('Key problem');
    expect(connectionBadge(reported('checkout_permission', off)).label).toBe('Key problem');
  });

  it('puts Managed Payments in doubt only when the cause is open', () => {
    const note = (c: StripeConnectionWire) => managedPaymentsNote(c.managedPayments, c.refusals);
    expect(note(reported('checkout'))).toMatch(/^Not certain/);
    expect(note(reported('checkout', off))).toMatch(/^Not active/);
    expect(note(reported('checkout_permission'))).toMatch(/^Active/);
  });
});

it('does not pass off a word of the person as something Stripe said', () => {
  const at = Date.UTC(2026, 11, 30);
  expect(managedPaymentsNote({ expected: true, state: 'active', from: 'person', at })).toContain(
    'You confirmed',
  );
  expect(managedPaymentsNote({ expected: true, state: 'active', from: 'stripe', at })).toContain(
    'a checkout',
  );
  expect(managedPaymentsNote({ expected: true, state: 'unknown', from: null, at: null })).toContain(
    'Not known',
  );
});

it('says which writes are not confirmed, and nothing once all are', () => {
  const all = stripeConnectionExample();
  expect(unconfirmedWritesNote(all)).toContain('Products, Prices (Hub key) and Checkout');
  expect(unconfirmedWritesNote({ ...all, unconfirmedWrites: [] })).toBeNull();
});

it('gives the address of the webhook only once the app has one, and none to a sandbox', () => {
  const url = 'https://shop.example/api/stripe/webhook';
  expect(connectSteps('live', url).join()).toContain(url);
  expect(connectSteps('live', null).join()).toContain('Once the app has a web address');
  expect(connectSteps('sandbox', url).join()).not.toContain(url);
});

it('says what became of a request, and nothing once it is done', () => {
  const request = billingConnectionExample().request!;
  expect(billingRequestNote(null)).toBeNull();
  expect(billingRequestNote({ ...request, state: 'done' })).toBeNull();
  const denied = billingRequestNote({ ...request, state: 'denied', detail: 'A person said no.' });
  expect(denied).toMatch(/Dev asked to disconnect .* A person said no\./);
});
