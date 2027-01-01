import { expect, it } from 'vitest';
import {
  complaintIn,
  isSubmission,
  type PageRequest,
  type SentControl,
} from './outreach-submission.js';

const control = (name: string, sent: string[], over: Partial<SentControl> = {}): SentControl => ({
  ...{ name, sent, unsent: [], box: false },
  ...over,
});
const ENTRY = [
  control('name', ['Ünits & "Co"']),
  control('text', ['one\ntwo']),
  control('tags', ['a', 'b']),
  control('agree', ['on'], { box: true }),
  control('news', [], { unsent: ['on'], box: true }),
];
const post = (body: string, over: object = {}): PageRequest =>
  ({
    ...{ url: () => 'https://d.example/done', method: () => 'POST', postData: () => body },
    ...{ resourceType: () => 'fetch', isNavigationRequest: () => false },
    ...{ redirectedFrom: () => null, redirectedTo: () => null, response: async () => null },
    ...over,
  }) as PageRequest;

const PAIRS: Array<[string, string]> = [
  ...([
    ['name', 'Ünits & "Co"'],
    ['text', 'one\r\ntwo'],
    ['tags', 'a'],
    ['tags', 'b'],
  ] as Array<[string, string]>),
  ['agree', 'on'],
];
const encoded = (pairs: Array<[string, string]>) => new URLSearchParams(pairs).toString();
const parts = (pairs: Array<[string, string]>) =>
  `${pairs.map(([n, v]) => `--b1\r\nContent-Disposition: form-data; name="${n}"\r\n\r\n${v}\r\n`).join('')}--b1--\r\n`;
const JSON_ENTRY = { name: 'Ünits & "Co"', text: 'one\ntwo', tags: ['a', 'b'], agree: true };

it('knows the entry in every way a form or a script sends it', () => {
  for (const body of [
    encoded(PAIRS),
    parts(PAIRS),
    JSON.stringify(JSON_ENTRY),
    JSON.stringify({ tool: { ...JSON_ENTRY, news: false } }),
  ]) {
    expect(isSubmission(post(body), ENTRY), body).toBe(true);
  }
  const nested = [control('tool[name]', ['x'])];
  expect(isSubmission(post('{"tool":{"name":"x"}}'), nested)).toBe(true);
  const get = { method: () => 'GET', url: () => `https://d.example/?${encoded(PAIRS)}` };
  expect(isSubmission(post('', { ...get, isNavigationRequest: () => true }), ENTRY)).toBe(true);
  expect(isSubmission(post('', get), ENTRY)).toBe(false);
});

it('takes no request for the entry that lacks a part of it or says something else', () => {
  PAIRS.forEach((_, left) => {
    const rest = PAIRS.filter((_p, i) => i !== left);
    for (const body of [encoded(rest), parts(rest)]) {
      expect(isSubmission(post(body), ENTRY), body).toBe(false);
    }
  });
  for (const body of [
    '',
    '{broken',
    // The right values under other names.
    encoded(PAIRS.map(([n, v]) => [n === 'tags' ? 'other' : n, v])),
    // A box the entry leaves empty.
    encoded([...PAIRS, ['news', 'on']]),
    JSON.stringify({ ...JSON_ENTRY, agree: false }),
  ]) {
    expect(isSubmission(post(body), ENTRY), body).toBe(false);
  }
  expect(isSubmission(post(encoded(PAIRS), { resourceType: () => 'ping' }), ENTRY)).toBe(false);
  expect(isSubmission(post('=x'), [control('', ['x'])])).toBe(false);
  expect(isSubmission(post('a=b'), [control('news', [], { unsent: ['on'] })])).toBe(false);
});

it('hears a no only in what the page did not say before', () => {
  expect(complaintIn('Errors are listed here', 'Errors are listed here\nThank you')).toBeNull();
  expect(complaintIn('', 'Thank you\nYour entry was rejected.')).toBe('Your entry was rejected.');
});
