import { visibleSettingsTabs } from './settingsTabs';
import { settingsTabScope } from '../../../shared/utils/settingsScopes';
// @ts-nocheck
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  CONNECTIONS_SETTINGS_PARAMS,
  normalizeSettingsTab,
  settingsSectionFor,
  createSectionScroller,
  SETTINGS_TABS,
} from './settingsTabs';
import { stripComments } from '@shared/sourceComments';
const VALID = ['notifications', 'general', 'servers', 'account', 'logs'];
const LEGACY = new Set(['orgs', 'heartbeats', 'crons', 'projects', 'agents', 'config']);
describe('normalizeSettingsTab', () => {
  it('keeps an exact valid tab id (e.g. the dashboard account shortcut)', () => {
    expect(normalizeSettingsTab('account', VALID, LEGACY)).toBe('account');
    expect(normalizeSettingsTab('logs', VALID, LEGACY)).toBe('logs');
  });
  it('aliases the renamed orgs tab to servers', () => {
    expect(normalizeSettingsTab('orgs', VALID, LEGACY)).toBe('servers');
  });
  it('collapses other legacy tab ids to general', () => {
    expect(normalizeSettingsTab('heartbeats', VALID, LEGACY)).toBe('general');
    expect(normalizeSettingsTab('agents', VALID, LEGACY)).toBe('general');
  });
  it('falls back to general for unknown or empty input', () => {
    expect(normalizeSettingsTab('mystery', VALID, LEGACY)).toBe('general');
    expect(normalizeSettingsTab('', VALID, LEGACY)).toBe('general');
    expect(normalizeSettingsTab(null, VALID, LEGACY)).toBe('general');
    expect(normalizeSettingsTab(undefined, VALID, LEGACY)).toBe('general');
  });
  it('accepts a Set of valid ids as well as an array', () => {
    expect(normalizeSettingsTab('account', new Set(VALID), LEGACY)).toBe('account');
  });
});

describe('SETTINGS_TABS', () => {
  const ids = SETTINGS_TABS.map((t) => t.id);

  it('has no Connections tab', () => {
    expect(ids).not.toContain('connections');
  });

  it('has no GitHub tab and sends old github deep links to Account > Connections', () => {
    expect(ids).not.toContain('github');
    expect(normalizeSettingsTab('github', ids, new Set())).toBe('account');
    expect(settingsSectionFor('github', undefined)).toBe('connections');
  });

  it('regression: old connections deep links land on Account > Connections', () => {
    expect(normalizeSettingsTab('connections', ids, new Set())).toBe('account');
    expect(settingsSectionFor('connections', undefined)).toBe('connections');
  });

  it('still lands account deep links on Account', () => {
    expect(normalizeSettingsTab('account', ids, new Set())).toBe('account');
    expect(settingsSectionFor('account', undefined)).toBeNull();
    expect(settingsSectionFor(undefined, undefined)).toBeNull();
  });
});

describe('connect-Google deep links', () => {
  it('open Account > Connections', () => {
    expect(
      normalizeSettingsTab(
        CONNECTIONS_SETTINGS_PARAMS.tab,
        SETTINGS_TABS.map((t) => t.id),
        new Set(),
      ),
    ).toBe('account');
    expect(
      settingsSectionFor(CONNECTIONS_SETTINGS_PARAMS.tab, CONNECTIONS_SETTINGS_PARAMS.section),
    ).toBe('connections');
  });

  it.each(['GmailScreen', 'CalendarScreen', 'DashboardHomeScreen'])(
    '%s navigates to Settings with the Connections params',
    (screen) => {
      const src = readFileSync(
        fileURLToPath(new URL(`../screens/${screen}.tsx`, import.meta.url)),
        'utf8',
      );
      expect(src).toContain("navigation.navigate('Settings', CONNECTIONS_SETTINGS_PARAMS)");
      expect(stripComments(`${screen}.tsx`, src)).not.toMatch(
        /navigate\('Settings', \{ tab: 'account' \}\)/,
      );
    },
  );
});

it('groups mobile settings as Project and admin-only Hub admin, without computer settings', () => {
  expect(visibleSettingsTabs(true).every((tab) => settingsTabScope(tab.id) !== 'computer')).toBe(
    true,
  );
  expect(visibleSettingsTabs(false).every((tab) => settingsTabScope(tab.id) === 'project')).toBe(
    true,
  );
  expect(visibleSettingsTabs(true).some((tab) => tab.id === 'global-api-keys')).toBe(true);
  expect(visibleSettingsTabs(false).some((tab) => tab.id === 'projects')).toBe(true);
});

describe('createSectionScroller', () => {
  it('scrolls on the first layout after a request', () => {
    const scrollTo = vi.fn();
    const scroller = createSectionScroller(scrollTo);
    scroller.request('connections');
    expect(scrollTo).not.toHaveBeenCalled();
    scroller.layout('connections', 420);
    expect(scrollTo).toHaveBeenCalledWith(420);
  });

  it('regression: retries a clamped scroll when the content grows at the same section y', () => {
    const scrollTo = vi.fn();
    const scroller = createSectionScroller(scrollTo);
    scroller.request('connections');
    scroller.layout('connections', 420);
    scroller.layout('connections', 420);
    scroller.contentChanged();
    expect(scrollTo).toHaveBeenCalledTimes(3);
    expect(scrollTo).toHaveBeenLastCalledWith(420);
  });

  it('regression: follows the section when sections above it finish loading', () => {
    const scrollTo = vi.fn();
    const scroller = createSectionScroller(scrollTo);
    scroller.request('connections');
    scroller.layout('connections', 420);
    scroller.layout('connections', 1100);
    expect(scrollTo).toHaveBeenLastCalledWith(1100);
  });

  it('stops following once the person scrolls', () => {
    const scrollTo = vi.fn();
    const scroller = createSectionScroller(scrollTo);
    scroller.request('connections');
    scroller.layout('connections', 420);
    scroller.release();
    scroller.layout('connections', 1100);
    scroller.contentChanged();
    expect(scrollTo).toHaveBeenCalledTimes(1);
  });

  it('regression: a request while Account is already mounted scrolls without a new layout', () => {
    const scrollTo = vi.fn();
    const scroller = createSectionScroller(scrollTo);
    scroller.layout('connections', 420);
    scroller.request('connections');
    expect(scrollTo).toHaveBeenCalledWith(420);
    scroller.request('connections');
    expect(scrollTo).toHaveBeenCalledTimes(2);
  });

  it('waits for a fresh layout once the section unmounted', () => {
    const scrollTo = vi.fn();
    const scroller = createSectionScroller(scrollTo);
    scroller.layout('connections', 420);
    scroller.forget('connections');
    scroller.request('connections');
    expect(scrollTo).not.toHaveBeenCalled();
    scroller.layout('connections', 500);
    expect(scrollTo).toHaveBeenCalledWith(500);
  });

  it('does nothing without a request', () => {
    const scrollTo = vi.fn();
    const scroller = createSectionScroller(scrollTo);
    scroller.request(null);
    scroller.layout('connections', 420);
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it('is what SettingsScreen uses, keyed on each navigation request', () => {
    const src = readFileSync(
      fileURLToPath(new URL('../screens/SettingsScreen.tsx', import.meta.url)),
      'utf8',
    );
    expect(src).toContain('sectionScroller.request(settingsSectionFor(routeTab, routeSection))');
    expect(src).toContain('onScrollBeginDrag={sectionScroller.release}');
    expect(src).toContain('onContentSizeChange={sectionScroller.contentChanged}');
    expect(src).toContain('}, [routeParams, routeTab, routeSection, sectionScroller]);');
  });
});
