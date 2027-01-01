import { describe, expect, it } from 'vitest';
import { pageHasAddress, pageHasQuotes } from './outreach-pages.js';
import { socialPlatformOf } from './outreach-platforms.js';
import { fieldRefusal, forbiddenField } from './outreach-fields.js';
import {
  addressKey,
  draftProblems,
  isOneAddress,
  likeness,
  linkedHosts,
  messageText,
  withCampaign,
  type DraftContent,
} from './outreach-rules.js';

const ownHosts = ['shop.example-apps.com', 'shop.example'];
const message = (over: Partial<DraftContent> = {}, target = {}): DraftContent => ({
  ...{ kind: 'message', reason: 'She runs the market.', subject: 'Orders for your stalls' },
  ...{ text: 'Have a look at https://shop.example/start.', rules: null, form: null },
  ...over,
  target: {
    ...{ name: 'Ada Lovelace', address: 'ada@market.org' },
    sourceUrl: 'https://market.org/contact',
    ...target,
  },
});
const problems = (d: DraftContent) => draftProblems(d, { ownHosts }).join(' ');

describe('a message', () => {
  it('is fine when it is honest and goes to one published address', () => {
    expect(problems(message())).toBe('');
  });

  it.each([
    ['https://evil.org/x'],
    ['see evil.org for more'],
    ['https://shop.example@evil.org/'],
    ['https://shop.example.evil.org/'],
    ['evil。org'],
    ['ｅｖｉｌ．org'],
    ['write to someone@evil.org'],
    ['mailto:someone'],
    ['ftp://files.evil.org/a'],
  ])('links nowhere but to the app: %s', (text) => {
    expect(problems(message({ text }))).toContain('Links may only point to the app itself');
  });

  it.each(['We use Node.js, e.g. for v1.2 and costs of 3.50', 'Start at shop.example today.'])(
    'takes no ordinary text for a link: %s',
    (text) => expect(problems(message({ text }))).toBe(''),
  );

  it.each([
    ...['a@b.org, c@d.org', 'a@b.org;c@d.org', 'Ada <a@b.org>', 'a@b.org\nBcc: c@d.org', 'nobody'],
    ...['a@b..org', ''],
  ])('goes to one address only: %j', (address) => {
    expect(isOneAddress(address)).toBe(false);
    expect(problems(message({}, { address }))).toContain('exactly one email address');
  });

  it.each(['abuse@market.org', 'no-reply@market.org', 'privacy@market.org'])(
    'goes to no mailbox with another purpose: %s',
    (address) => expect(problems(message({}, { address }))).toContain('not there for messages'),
  );

  it.each(['team@market.org', 'Ada, Bob', 'Ada & Bob', '1'])('names one person: %s', (name) => {
    expect(problems(message({}, { name }))).toContain('one named person');
  });

  it.each(['Re: orders', 'RE[2]: orders', 'Fwd: orders', 'AW: orders', ' re : orders', '[Re]: a'])(
    'does not pretend to be a reply: %s',
    (subject) => expect(problems(message({ subject }))).toContain('pretends to be a reply'),
  );
  it.each(['URGENT: your stall', 'Last chance', 'Invoice 2231', 'Action required'])(
    'claims no urgency: %s',
    (subject) => expect(problems(message({ subject }))).toContain('claims an urgency'),
  );
  it.each([
    ...['As we discussed last week', 'It was great to meet you', 'Following up on our call'],
    ...['when we last spoke', 'As promised, here it is', 'You asked me to write'],
  ])('invents no acquaintance: %s', (text) => {
    expect(problems(message({ text }))).toContain('know each other');
  });
  it.each(['I wrote this by hand.', 'This is not an automated mail.'])(
    'does not say that a person wrote it: %s',
    (text) => expect(problems(message({ text }))).toContain('by hand'),
  );

  it('has an address with a public source that is no social platform', () => {
    for (const sourceUrl of [
      undefined,
      'http://market.org',
      'https://10.0.0.1/',
      'https://localhost/',
    ]) {
      expect(problems(message({}, { sourceUrl }))).toContain('sourceUrl');
    }
    expect(problems(message({}, { sourceUrl: 'https://www.linkedin.com/in/ada' }))).toContain(
      'social platform',
    );
  });

  it('holds no secret and nothing hidden', () => {
    expect(problems(message({ text: 'key ghp_abcdefghijklmnopqrstuvwxyz0123456789' }))).toContain(
      'looks like a secret',
    );
    expect(problems(message({ text: `hello${String.fromCodePoint(0x200b)}there` }))).toContain(
      'nobody can see',
    );
    expect(problems(message({ subject: 'two\nlines' }))).toContain('subject of one line');
  });

  it('always says who it is from, that it is advertising, and how to opt out', () => {
    const text = messageText(
      'Hello',
      message().target,
      { senderName: 'Owner Inc', senderAddress: '1 Main Street\nUlm' },
      'Orders',
    );
    for (const part of [
      ...['Owner Inc', '1 Main Street, Ulm', 'advertises Orders', 'automated assistant'],
      ...['https://market.org/contact', 'reply and say so'],
    ]) {
      expect(text).toContain(part);
    }
  });
});

describe('other kinds', () => {
  it('a directory entry has no field for an account, a payment or a phone, and no platform', () => {
    const entry = (label: string, url = 'https://tools.org/submit'): DraftContent => ({
      ...message({ kind: 'directory', subject: '', text: '' }),
      target: { name: 'Tools', url },
      form: { fields: [{ selector: '#a', label, value: '{{contact_email}}' }], submit: '#s' },
    });
    expect(problems(entry('Email'))).toBe('');
    for (const label of ['Password', 'Card number', 'Phone', 'CAPTCHA']) {
      expect(problems(entry(label))).toContain('is not filled in for a directory');
    }
    expect(problems(entry('Name', 'https://www.producthunt.com/posts/new'))).toContain(
      'social platform',
    );
  });

  it('tells a forbidden field from a word that only contains its name', () => {
    for (const name of ['card_number', 'cardNumber', '#vat-id', 'tel', 'Mobile', 'cc-exp']) {
      expect(forbiddenField({ names: [name] }), name).not.toBeNull();
    }
    for (const name of ['Private note', 'What motivates you?', 'Taxonomy', 'Hotel', 'Scorecard']) {
      expect(forbiddenField({ names: [name] }), name).toBeNull();
    }
  });

  it.each([
    [{ type: 'tel', names: ['n'] }, 'a phone number'],
    [{ autocomplete: 'section-a shipping street-address', names: ['a'] }, 'a postal address'],
    [{ autocomplete: 'cc-number', names: ['a'] }, 'a payment'],
    [{ autocomplete: 'bday-year', names: ['a'] }, 'a date of birth'],
    [{ type: 'password', names: ['a'] }, 'a password or a sign-in code'],
    [{ type: 'file', names: ['Logo'] }, 'a file'],
    [{ names: ['postalCode'] }, 'a postal address'],
    [{ names: ['Straße und Hausnummer'] }, 'a postal address'],
    [{ names: ['Passport number'] }, 'a national or tax number'],
    [{ names: ["Driver's license"] }, 'a national or tax number'],
    [{ names: ['Date of birth'] }, 'a date of birth'],
  ])('knows a forbidden field by its type, its autocomplete or its words: %j', (field, what) => {
    expect(forbiddenField(field)).toBe(what);
  });

  it.each(['Email address', 'emailAddress', 'Website address', 'Web address', 'Adresse e-mail'])(
    'takes an address nobody lives at for no postal one: %s',
    (name) => expect(forbiddenField({ names: [name] })).toBeNull(),
  );

  it('fills in only what the page says what it is for', () => {
    const field = (type: string, ...labels: string[]) => ({ type, labels, names: labels });
    expect(fieldRefusal(field('text', 'Tool name'), 'Name')).toBeNull();
    expect(fieldRefusal(field('text', ' '), 'Name')).toContain('cannot tell');
    expect(fieldRefusal(field('color', 'Brand'), 'Brand')).toContain('cannot tell');
    expect(fieldRefusal(field('text', 'Call you at (phone)'), 'Contact')).toContain(
      'a phone number in the field the draft calls "Contact"',
    );
  });

  it('a community post quotes the rules', () => {
    const post = message({ kind: 'community_post', subject: '' });
    post.target = { name: 'Forum', url: 'https://forum.org/' };
    expect(problems(post)).toContain('quote the rules');
    post.rules = {
      quotes: ['Own tools on Fridays only.'],
      url: 'https://forum.org/r',
      found: true,
    };
    expect(problems(post)).toBe('');
  });
});

it('puts the campaign of the draft on links to the app, and on no others', () => {
  const tag = 'outreach-post-a1b2c3';
  expect(
    withCampaign(
      'Go to https://shop.example/a?utm_source=x&b=1#top. Or https://evil.org/',
      ownHosts,
      tag,
    ),
  ).toBe(`Go to https://shop.example/a?b=1&utm_campaign=${tag}#top. Or https://evil.org/`);
  expect(linkedHosts(`https://shop.example/?utm_campaign=${tag}`)).toEqual(['shop.example']);
});

it('knows one mailbox in every spelling', () => {
  expect(addressKey('A.da+news@GoogleMail.com')).toBe(addressKey('ada@gmail.com'));
  expect(addressKey('a.da@market.org')).not.toBe(addressKey('ada@market.org'));
});

it('measures likeness by shared runs of three words', () => {
  const text = 'We made a small app that shows market traders what was ordered for tomorrow';
  expect(likeness(text, text.toUpperCase() + '!!')).toBe(1);
  expect(likeness(text, `${text}. And this is a longer text with much more in it.`)).toBe(1);
  expect(likeness(text, text.replace('traders', 'sellers'))).toBeGreaterThanOrEqual(0.5);
  expect(likeness(text, 'How do you keep track of preorders for your stall on busy days?')).toBe(0);
});

it('covers everything under a platform and nothing that only looks like one', () => {
  expect(socialPlatformOf('https://old.reddit.com/r/a')).toBe('reddit.com');
  expect(socialPlatformOf('https://REDDIT.com.:443/')).toBe('reddit.com');
  expect(socialPlatformOf('https://notreddit.com/')).toBeNull();
  expect(socialPlatformOf('https://reddit.com.example.org/')).toBeNull();
});

it('finds an address and quotes on a page, apart from markup', () => {
  const html =
    '<p>Mail: ada&#64;market.org</p><a href="mailto:bob%40market.org">Bob</a><!-- x@y.org -->';
  expect(pageHasAddress(html, 'Ada@market.org')).toBe(true);
  expect(pageHasAddress(html, 'bob@market.org')).toBe(true);
  expect(pageHasAddress(html, 'da@market.org')).toBe(false);
  expect(pageHasAddress(html, 'x@y.org')).toBe(false);
  expect(pageHasQuotes('<li>No <b>ads</b>, please.</li>', ['no ads please'])).toBe(true);
});
