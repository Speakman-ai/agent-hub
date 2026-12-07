import { visibleSettingsTabs } from './settingsTabs';
import { settingsTabScope } from '../../../shared/utils/settingsScopes';
// @ts-nocheck
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CONNECTIONS_SETTINGS_PARAMS, normalizeSettingsTab, SETTINGS_TABS } from './settingsTabs';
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

  it('lists Connections directly after Account', () => {
    expect(ids.indexOf('connections')).toBe(ids.indexOf('account') + 1);
  });

  it('has no GitHub tab and sends old github deep links to Connections', () => {
    expect(ids).not.toContain('github');
    expect(normalizeSettingsTab('github', ids, new Set())).toBe('connections');
  });

  it('still lands account deep links on Account', () => {
    expect(normalizeSettingsTab('account', ids, new Set())).toBe('account');
  });
});

describe('connect-Google deep links', () => {
  it('open the Connections tab', () => {
    expect(
      normalizeSettingsTab(
        CONNECTIONS_SETTINGS_PARAMS.tab,
        SETTINGS_TABS.map((t) => t.id),
        new Set(),
      ),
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
      expect(src).not.toMatch(/navigate\('Settings', \{ tab: 'account' \}\)/);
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
