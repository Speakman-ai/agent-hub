import { describe, expect, it } from 'vitest';
import {
  ENTRY,
  GMAIL,
  MESSAGE,
  NEWS,
  POST,
  UNKNOWN_STATE,
  outreach,
  outreachDraft,
} from '../test/outreach.js';
import { OUTREACH_ERROR, type OutreachErrorCode } from './outreach.js';
import {
  approvable,
  approveAllQuestion,
  broughtText,
  copyText,
  draftActions,
  draftGroups,
  attentionLines,
  attentionTitle,
  draftStateLabel,
  localDay,
  sentMoment,
  settingsForm,
  settingsPatch,
  shownText,
  targetLink,
  unaskedText,
} from './outreachView.js';

const offered = (d: Parameters<typeof draftActions>[0]) =>
  Object.entries(draftActions(d)).flatMap(([name, on]) => (on ? [name] : []));
const refusedFor = (code: OutreachErrorCode, kind = MESSAGE) => ({
  ...kind,
  onApproval: { action: 'copy' as const, code, text: 'Why not.' },
});

describe('what is offered for a draft', () => {
  it('follows who sends the kind', () => {
    expect(offered(MESSAGE)).toEqual(['edit', 'approve', 'decline', 'copy', 'markSent']);
    expect(offered(ENTRY)).toEqual(['edit', 'approve', 'decline', 'copy', 'markSent']);
    expect(offered(NEWS)).toEqual(['edit', 'approve', 'decline']);
    expect(offered(POST)).toEqual(['edit', 'decline', 'copy', 'markSent']);
  });

  it('leaves out what the server refuses, and what would help to write to somebody who said no', () => {
    expect(offered(refusedFor(OUTREACH_ERROR.noGmail))).toEqual([
      ...['edit', 'decline', 'copy', 'markSent'],
    ]);
    expect(offered(refusedFor(OUTREACH_ERROR.optedOut))).toEqual(['decline']);
    expect(offered(refusedFor(OUTREACH_ERROR.messagedBefore))).toEqual(['decline']);
    expect(offered(refusedFor(OUTREACH_ERROR.refused))).toEqual(['edit', 'decline']);
    // It went to some of them, and only a person can say what that means.
    expect(offered(refusedFor(OUTREACH_ERROR.personSends, NEWS))).toContain('markSent');
  });

  it('is nothing for a member who may not decide, once it was sent, and in an unknown state', () => {
    expect(offered({ ...MESSAGE, canDecide: false })).toEqual([]);
    expect(offered(outreachDraft({ state: 'sent_by_hub' }))).toEqual([]);
    expect(offered(UNKNOWN_STATE)).toEqual([]);
    expect(draftStateLabel(UNKNOWN_STATE)).toBe('Could not confirm, check it yourself');
    expect(offered(outreachDraft({ state: 'approved' }))).toEqual(['decline']);
    // Nobody knows whether it arrived, so it is not sent again from here.
    expect(offered(outreachDraft({ state: 'unconfirmed' }))).toEqual(['decline', 'markSent']);
  });
});

it('says what needs the person, and how many are drafted where that is more', () => {
  const counts = { drafted: 2, toAnswer: 0, toCheck: 1, needsAttention: 1 };
  expect(attentionTitle(counts)).toBe(
    '1 outreach item needs your attention: 1 unconfirmed to check',
  );
  expect(attentionLines(counts)).toEqual([
    '1 was tried and not confirmed: look whether it arrived.',
    'Drafted in all: 2, with those that need no answer from you.',
  ]);
  expect(attentionLines({ drafted: 1, toAnswer: 1, toCheck: 0, needsAttention: 1 })).toEqual([
    '1 outreach draft waits for an answer.',
  ]);
});

it('groups by kind, with what is open apart from what was answered', () => {
  const sent = outreachDraft({ id: 's', state: 'sent_by_hub', decidedAt: '2026-12-31T00:00:00Z' });
  const no = outreachDraft({ id: 'n', state: 'declined', decidedAt: '2027-01-01T00:00:00Z' });
  const groups = draftGroups([UNKNOWN_STATE, sent, no, MESSAGE, POST]);
  expect(groups.map((g) => [g.kind, g.open.map((d) => d.id), g.answered.map((d) => d.id)])).toEqual(
    [
      ['community_post', ['c1'], []],
      ['message', ['u1', 'm1'], ['n', 's']],
      ['directory', [], []],
      ['announcement', [], []],
    ],
  );
});

it('shows the added lines of a message until it was sent, also after it was declined', () => {
  for (const state of ['drafted', 'approved', 'declined'] as const) {
    expect(shownText(outreachDraft({ state }))).toBe(MESSAGE.fullText);
  }
  expect(shownText(outreachDraft({ state: 'sent_by_hub' }))).toBe(MESSAGE.text);
});

it('opens web addresses only', () => {
  expect(targetLink(POST)!.href).toBe('https://forum.example/tools');
  const odd = { ...POST, target: { name: 'X', url: 'javascript:alert(1)' } };
  expect(targetLink(odd)).toBeNull();
  expect(targetLink(MESSAGE)!.href).toBe('mailto:nora@news.example?subject=A%20tip');
});

it('copies what was edited, and a form with the contact filled in', () => {
  expect(copyText({ ...POST, text: ' Edited.\n' }, '')).toBe(' Edited.\n');
  expect(copyText(ENTRY, 'Shop Ltd')).toBe(`Name: Orders\nContact: ${GMAIL}`);
});

describe('approve all', () => {
  it('covers what waits and the Hub can send', () => {
    const no = outreachDraft({ id: 'n', state: 'declined' });
    const blocked = { ...refusedFor(OUTREACH_ERROR.noGmail), id: 'x' };
    expect(approvable([NEWS, ENTRY, MESSAGE, POST, no, blocked]).map((d) => d.id)).toEqual([
      ...['a1', 'd1', 'm1'],
    ]);
  });

  it('says how many of each kind, and the Gmail account', () => {
    const two = [MESSAGE, outreachDraft({ id: 'm2' }), ENTRY, NEWS];
    expect(approveAllQuestion(two)).toContain(
      'This sends 2 messages, 1 announcement and 1 directory entry. Messages go out from the Gmail account me@gmail.example.',
    );
    expect(approveAllQuestion([NEWS])).not.toContain('Gmail');
  });
});

it('says unknown and not zero', () => {
  expect(broughtText({ visits: null, signUps: null })).toContain('unknown');
  expect(broughtText({ visits: 3, signUps: null })).toContain(
    '3 visits and an unknown number of sign-ups',
  );
  expect(broughtText({ visits: 1, signUps: 0 })).toContain('1 visit and 0 sign-ups');
});

it('takes a day until today where the person is', () => {
  const now = new Date(2027, 0, 2, 9, 30);
  expect(sentMoment('2027-01-02', now)).toBe(now.toISOString());
  expect(localDay(new Date(sentMoment('2026-12-31', now)!))).toBe('2026-12-31');
  for (const wrong of ['2027-01-03', '2027-02-30', '1/2/2027', ''])
    expect(sentMoment(wrong, now)).toBeNull();
});

describe('settings', () => {
  const before = settingsForm(outreach());
  it('sends only what changed', () => {
    expect(settingsPatch(before, before)).toEqual({ patch: {} });
    const message = { on: true, limit: '5' };
    expect(settingsPatch(before, { ...before, kinds: { ...before.kinds, message } })).toEqual({
      patch: { dailyLimits: { message: 5 }, sendWithoutAsking: { message: true } },
    });
  });
  it('refuses a limit the server does not take', () => {
    const message = { on: false, limit: '0' };
    expect(settingsPatch(before, { ...before, kinds: { ...before.kinds, message } })).toEqual({
      error: 'Messages: give a number from 1 to 100.',
    });
  });
  it('says what then leaves with no review, from where and how much', () => {
    expect(unaskedText('message', 5, GMAIL)).toBe(
      'When this is on, up to 5 messages a day go out from your Gmail account me@gmail.example, and nobody reads them first. Who is contacted is your responsibility.',
    );
  });
});
