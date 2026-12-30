import { describe, expect, it } from 'vitest';
import { FINALIZE_AUTOMATION_LEVELS } from './sessionLabels';
import {
  ownerGoneWarning,
  parseSignalLimit,
  sessionsBlockedReason,
  shipConfirmation,
  shipsByItself,
  signalEpicOptions,
  signalRefusalMessage,
} from './signalSettingsForm';
import { signalListEmptyText, signalRowTitle } from './signalListText';
import { signalSettings, signalSourceOf, type SignalOwnerList } from './signals';

const owner = { userId: 'u1', name: 'Ana', available: true };

describe('production signals settings', () => {
  it('says why sessions cannot be turned on', () => {
    const off = signalSettings(null).sources.logIssues;
    const on = { ...off, fileCards: true };
    expect(sessionsBlockedReason(off, owner)).toBe('Turn on File cards first.');
    expect(sessionsBlockedReason(on, null)).toBe('Choose a session owner first.');
    expect(sessionsBlockedReason(on, { ...owner, available: false })).toMatch(/left this project/);
    expect(sessionsBlockedReason(on, owner)).toBeNull();
  });

  it('warns only about an owner who is gone', () => {
    const list = (current: SignalOwnerList['current'], canChange = true) =>
      ownerGoneWarning({ owners: [], current, canChange });
    expect(list(null)).toBeNull();
    expect(list(owner)).toBeNull();
    expect(list({ ...owner, available: false })).toMatch(/^Ana left.*no sessions start\. Choose/);
    expect(list({ ...owner, name: null, available: false }, false)).toMatch(
      /^The session owner left.*An Admin or Owner can choose/,
    );
  });

  it('asks before the two levels that ship, and names the public intake for bug reports', () => {
    expect(FINALIZE_AUTOMATION_LEVELS.filter(shipsByItself)).toEqual(['push', 'merge']);
    const merge = shipConfirmation('log_issue', 'merge');
    expect(merge.title).toBe('Use Auto Merge for Log issues?');
    expect(merge.text).toContain('will ship without a person starting it');
    expect(merge.text).toContain('merges it');
    expect(merge.text).not.toContain('public intake form');
    expect(shipConfirmation('bug_report', 'push').text).toContain('public intake form');
  });

  it('takes whole numbers in range as limits', () => {
    expect(parseSignalLimit('cardsPerDay', ' 200 ')).toBe(200);
    for (const text of ['', '0', '201', '1.5', '-1', '1e1', 'x']) {
      expect(parseSignalLimit('cardsPerDay', text)).toBeNull();
    }
    expect(parseSignalLimit('maxSessions', '21')).toBeNull();
  });

  it('has a message for each refusal, and else the one of the server', () => {
    const say = (field: Parameters<typeof signalRefusalMessage>[0], code: string) =>
      signalRefusalMessage(field, Object.assign(new Error('raw'), { code }));
    expect(say('owner', 'signals_owner_requires_admin')).toMatch(/Only an Admin or Owner/);
    expect(say('owner', 'signals_owner_required')).toMatch(/Turn off Auto create sessions/);
    expect(say('logIssues.autoCreateSessions', 'signals_owner_required')).toMatch(/^Choose/);
    expect(say('owner', 'signals_owner_not_member')).toMatch(/Choose someone else/);
    expect(say('logIssues.autoCreateSessions', 'signals_sessions_need_cards')).toMatch(
      /File cards/,
    );
    expect(say('epicId', 'signals_epic_unknown')).toMatch(/no longer on the board/);
    expect(say('cardsPerDay', 'signals_invalid')).toMatch(/does not accept/);
    expect(signalRefusalMessage('epicId', new Error('403: Admin only'))).toBe('Admin only');
    expect(signalRefusalMessage('epicId', null)).toMatch(/could not be saved/);
  });

  it('offers epics that are not done, and always the stored one', () => {
    const rows = [
      { id: 'a', name: 'Open', state: null },
      { id: 'b', name: 'Done', state: 'done' },
    ];
    expect(signalEpicOptions(rows, null).map((e) => e.id)).toEqual(['a']);
    expect(signalEpicOptions({ epics: rows }, 'b').map((e) => e.id)).toEqual(['a', 'b']);
    expect(signalEpicOptions(rows, 'gone')[0]).toMatchObject({ id: 'gone' });
    expect(signalEpicOptions(null, null)).toEqual([]);
  });

  it('tells an empty list of signals that are off from one that has none', () => {
    const signals = signalSettings(null);
    expect(signalListEmptyText({ signals }, false)).toMatch(/are off/);
    expect(signalListEmptyText({ signals }, true)).toMatch(/filters/);
    signals.sources.bugReports.fileCards = true;
    expect(signalListEmptyText({ signals }, false)).toMatch(/No signals yet/);
  });

  it('leaves the source out of a title that starts with it', () => {
    const row = { source: 'log_issue' as const };
    expect(signalRowTitle({ ...row, title: 'Log issue: Boom: late' })).toBe('Boom: late');
    expect(signalRowTitle({ ...row, title: 'Bug report: x' })).toBe('Bug report: x');
  });

  it('knows the source of a board card', () => {
    expect(signalSourceOf('infra_alert')).toBe('infra_alert');
    expect(signalSourceOf(null)).toBeNull();
    expect(signalSourceOf('other')).toBeNull();
  });
});
