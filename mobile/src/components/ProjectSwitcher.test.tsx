import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  Modal: 'Modal',
  ScrollView: 'ScrollView',
  StyleSheet: { create: (styles: any) => styles },
  Text: 'Text',
  TextInput: 'TextInput',
  TouchableOpacity: 'TouchableOpacity',
  View: 'View',
}));
vi.mock('../utils/api', () => ({ api: {} }));
vi.mock('../utils/config', () => ({ getApiBaseUrl: () => 'https://hub.example.com/api' }));

import { ProjectSwitcherContent } from './ProjectSwitcher';

const noop = () => undefined;
const projects = [
  { id: 'a', name: 'Alpha' },
  { id: 'b', name: 'Beta' },
  { id: 'c', name: 'Gamma' },
];

function render(over: Partial<React.ComponentProps<typeof ProjectSwitcherContent>> = {}) {
  return renderToStaticMarkup(
    <ProjectSwitcherContent
      projects={projects}
      groups={{ labels: ['Work'], projects: { a: 'Work', c: 'Work' } }}
      query=""
      onQueryChange={noop}
      activeProjectId="a"
      hubLabel="hub.example.com"
      edit={null}
      onSelect={noop}
      onStartEdit={noop}
      onEditChange={noop}
      onSaveEdit={noop}
      onClearGroup={noop}
      onAddProject={noop}
      {...over}
    />,
  );
}

describe('mobile ProjectSwitcherContent', () => {
  it('groups by label with Ungrouped last and shows the Hub host', () => {
    const html = render();
    expect(html.indexOf('project-switcher-group-Work')).toBeLessThan(
      html.indexOf('project-switcher-group-ungrouped'),
    );
    expect(html).toContain('Ungrouped');
    expect(html).toContain('hub.example.com');
    expect(html).toContain('project-switcher-add');
  });

  it('shows empty and no-match states', () => {
    expect(render({ projects: [] })).toContain('No projects yet.');
    expect(render({ query: 'zzz' })).toContain('No projects match.');
  });

  it('offers rename and remove only for a grouped project being edited', () => {
    const grouped = render({ edit: { projectId: 'a', kind: 'set', from: 'Work', value: 'Work' } });
    expect(grouped).toContain('project-switcher-rename-group');
    expect(grouped).toContain('project-switcher-clear-group');
    const loose = render({ edit: { projectId: 'b', kind: 'set', from: null, value: '' } });
    expect(loose).toContain('project-switcher-group-input');
    expect(loose).not.toContain('project-switcher-clear-group');
  });
});
