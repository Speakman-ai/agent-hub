import { describe, expect, it } from 'vitest';
import {
  parseProjectSettingsView,
  projectSettingsSectionsFor,
  projectSettingsView,
} from './projectSettingsSections.js';
import { projectDestinationGroups, webDestinationActive } from './projectDestinations.js';

describe('project settings section routes', () => {
  it('parses the bare route to the default section', () => {
    expect(parseProjectSettingsView('project-settings:p1')).toEqual({
      projectId: 'p1',
      section: 'session-setup',
    });
  });

  it('parses a named section and falls back on an unknown one', () => {
    expect(parseProjectSettingsView('project-settings:p1:git')).toEqual({
      projectId: 'p1',
      section: 'git',
    });
    expect(parseProjectSettingsView('project-settings:p1:nope')?.section).toBe('session-setup');
  });

  it('ignores other views and an empty project', () => {
    expect(parseProjectSettingsView('project-agents:p1')).toBeNull();
    expect(parseProjectSettingsView('project-settings:')).toBeNull();
  });

  it('builds the bare route for the default section so old links stay canonical', () => {
    expect(projectSettingsView('p1')).toBe('project-settings:p1');
    expect(projectSettingsView('p1', 'session-setup')).toBe('project-settings:p1');
    expect(projectSettingsView('p1', 'rules')).toBe('project-settings:p1:rules');
  });

  it('has Autonomy, Goals, Setup, Database and Payments sections only on a project created with the option', () => {
    const keys = (project: any) => projectSettingsSectionsFor(project).map((s) => s.key);
    for (const key of ['autonomy', 'goals', 'setup', 'database', 'billing']) {
      expect(keys({ autonomy: { enabled: false } })).toContain(key);
      expect(keys({})).not.toContain(key);
      expect(keys(null)).not.toContain(key);
    }
  });

  it('keeps the sidebar entry active on every section, for that project only', () => {
    const entry = projectDestinationGroups({})
      .flatMap((g) => g.entries)
      .find((e) => e.key === 'project-settings')!;
    expect(webDestinationActive(entry, 'p1', 'project-settings:p1')).toBe(true);
    expect(webDestinationActive(entry, 'p1', 'project-settings:p1:alerts')).toBe(true);
    expect(webDestinationActive(entry, 'p1', 'project-settings:p2:alerts')).toBe(false);
  });
});
