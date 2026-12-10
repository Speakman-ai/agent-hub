/**
 * RulesSettingsSection mounted with react-test-renderer: committed rules with
 * parse and load errors, the always-on budget, personal rule create, enable,
 * delete with confirm, Propose to project and Test a path.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PersonalRule, ProjectRuleSummary } from '@shared/utils/projectRules';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const TestRenderer = (await import('react-test-renderer')).default;
const { act } = await import('react-test-renderer');

function nativeHost(name: string) {
  return ({ children, ...props }: any) => React.createElement(name, props, children);
}

const t = vi.hoisted(() => ({
  alert: vi.fn(),
  api: {
    getProjectRules: vi.fn(),
    listPersonalRules: vi.fn(),
    getProjectRule: vi.fn(),
    createPersonalRule: vi.fn(),
    updatePersonalRule: vi.fn(),
    deletePersonalRule: vi.fn(),
    matchProjectRules: vi.fn(),
    createSession: vi.fn(),
  },
}));

vi.mock('react-native', () => ({
  ActivityIndicator: nativeHost('ActivityIndicator'),
  Alert: { alert: t.alert },
  StyleSheet: { create: (s: any) => s },
  Switch: nativeHost('Switch'),
  Text: nativeHost('Text'),
  TextInput: nativeHost('TextInput'),
  TouchableOpacity: nativeHost('TouchableOpacity'),
  View: nativeHost('View'),
}));
vi.mock('../utils/api', () => ({ api: t.api }));

const { default: RulesSettingsSection } = await import('./RulesSettingsSection');

function committed(name: string, extra: Partial<ProjectRuleSummary> = {}): ProjectRuleSummary {
  return {
    name,
    source: 'agent-hub',
    path: `.agent-hub/rules/${name}.md`,
    description: null,
    globs: [],
    alwaysApply: false,
    mode: 'manual',
    bytes: 100,
    parseError: null,
    ...extra,
  };
}

function personal(id: string, extra: Partial<PersonalRule> = {}): PersonalRule {
  return {
    id,
    projectId: 'proj',
    name: id,
    description: null,
    globs: [],
    alwaysApply: false,
    mode: 'manual',
    body: 'body',
    enabled: true,
    createdAt: '',
    updatedAt: '',
    ...extra,
  };
}

const textOf = (node: any): string => {
  const walk = (n: any): string =>
    typeof n === 'string' ? n : (n?.children ?? []).map(walk).join('');
  return walk(node);
};

const byId = (tree: any, id: string) => tree.root.find((n: any) => n.props.testID === id);
const hasId = (tree: any, id: string) =>
  tree.root.findAll((n: any) => n.props.testID === id).length > 0;

async function mount(
  rules: ProjectRuleSummary[],
  mine: PersonalRule[],
  props: Record<string, unknown> = {},
) {
  t.api.getProjectRules.mockResolvedValue({
    project_id: 'proj',
    session_id: null,
    rules,
    errors: [],
  });
  t.api.listPersonalRules.mockResolvedValue({ rules: mine });
  let tree: any;
  await act(async () => {
    tree = TestRenderer.create(<RulesSettingsSection projectId="proj" {...props} />);
  });
  await act(async () => {});
  return tree;
}

async function press(tree: any, id: string) {
  await act(async () => {
    byId(tree, id).props.onPress();
  });
}

describe('RulesSettingsSection', () => {
  beforeEach(() => {
    for (const fn of Object.values(t.api)) fn.mockReset();
    t.alert.mockReset();
  });

  it('lists committed rules with mode, size and parse errors, and opens a body', async () => {
    t.api.getProjectRules.mockResolvedValue({
      project_id: 'proj',
      session_id: null,
      rules: [
        committed('style/react', { mode: 'auto', globs: ['*.tsx'], bytes: 2048 }),
        committed('broken', { parseError: 'Invalid YAML' }),
      ],
      errors: [{ path: '.agent-hub/rules/big.md', message: 'too large' }],
    });
    t.api.listPersonalRules.mockResolvedValue({ rules: [] });
    let tree: any;
    await act(async () => {
      tree = TestRenderer.create(<RulesSettingsSection projectId="proj" />);
    });
    await act(async () => {});

    const row = textOf(byId(tree, 'rules-committed-row-style/react'));
    expect(row).toContain('Auto-attached');
    expect(row).toContain('*.tsx');
    expect(row).toContain('.agent-hub/rules/style/react.md');
    expect(textOf(byId(tree, 'rules-parse-error-broken'))).toContain(
      'Invalid YAML. Loaded as manual.',
    );
    expect(textOf(byId(tree, 'rules-load-error-.agent-hub/rules/big.md'))).toContain('too large');
    expect(hasId(tree, 'rules-personal-empty')).toBe(true);

    t.api.getProjectRule.mockResolvedValue({ rule: { body: 'Use hooks.' } });
    await press(tree, 'rules-view-style/react');
    expect(t.api.getProjectRule).toHaveBeenCalledWith('proj', 'style/react');
    expect(textOf(byId(tree, 'rules-body-style/react'))).toBe('Use hooks.');
  });

  it('warns when always-on rules pass the 12 KB budget', async () => {
    const tree = await mount([committed('big', { mode: 'always', bytes: 13 * 1024 })], []);
    expect(hasId(tree, 'rules-always-warning')).toBe(true);
    const ok = await mount([committed('small', { mode: 'always', bytes: 10 })], []);
    expect(hasId(ok, 'rules-always-warning')).toBe(false);
  });

  it('creates a rule for all projects and shows the derived mode', async () => {
    const tree = await mount([], []);
    await press(tree, 'personal-rule-new');
    await act(async () => {
      byId(tree, 'personal-rule-name').props.onChangeText('terse');
      byId(tree, 'personal-rule-globs').props.onChangeText('*.md');
      byId(tree, 'personal-rule-body').props.onChangeText('Be terse.');
    });
    expect(textOf(byId(tree, 'personal-rule-mode'))).toContain('Auto-attached');
    await press(tree, 'personal-rule-scope-all');
    t.api.createPersonalRule.mockResolvedValue(personal('new', { name: 'terse', projectId: null }));
    await press(tree, 'personal-rule-save');
    expect(t.api.createPersonalRule).toHaveBeenCalledWith('proj', {
      name: 'terse',
      description: null,
      globs: '*.md',
      alwaysApply: false,
      body: 'Be terse.',
      projectId: null,
    });
    expect(hasId(tree, 'personal-rule-form')).toBe(false);
    expect(textOf(byId(tree, 'personal-rule-row-new'))).toContain('All my projects');
  });

  it('blocks saving a body over the cap', async () => {
    const tree = await mount([], []);
    await press(tree, 'personal-rule-new');
    await act(async () => {
      byId(tree, 'personal-rule-name').props.onChangeText('big');
      byId(tree, 'personal-rule-body').props.onChangeText('a'.repeat(32 * 1024 + 1));
    });
    expect(byId(tree, 'personal-rule-save').props.disabled).toBe(true);
    expect(textOf(byId(tree, 'personal-rule-size'))).toContain('Shorten the text to save.');
  });

  it('toggles enabled and deletes after confirming', async () => {
    const tree = await mount([], [personal('r1')]);
    t.api.updatePersonalRule.mockResolvedValue(personal('r1', { enabled: false }));
    await act(async () => {
      byId(tree, 'personal-rule-enabled-r1').props.onValueChange(false);
    });
    expect(t.api.updatePersonalRule).toHaveBeenCalledWith('proj', 'r1', { enabled: false });
    expect(byId(tree, 'personal-rule-enabled-r1').props.value).toBe(false);

    await press(tree, 'personal-rule-delete-r1');
    expect(t.api.deletePersonalRule).not.toHaveBeenCalled();
    const buttons = t.alert.mock.calls[0][2];
    t.api.deletePersonalRule.mockResolvedValue(undefined);
    await act(async () => {
      buttons.find((b: any) => b.text === 'Delete').onPress();
    });
    expect(t.api.deletePersonalRule).toHaveBeenCalledWith('proj', 'r1');
    expect(hasId(tree, 'personal-rule-row-r1')).toBe(false);
  });

  it('proposes a rule through a Build session and opens it', async () => {
    const onSessionStarted = vi.fn();
    const tree = await mount([], [personal('r1', { name: 'terse' })], {
      proposeAgentId: 'dev',
      onSessionStarted,
    });
    t.api.createSession.mockResolvedValue({ id: 's1', agent_id: 'dev' });
    await press(tree, 'personal-rule-propose-r1');
    const [agentId, name, opts] = t.api.createSession.mock.calls[0];
    expect(agentId).toBe('dev');
    expect(name).toBe('Add rule terse');
    expect(opts).toMatchObject({ autoStart: true, buildMode: true });
    expect(opts.seedMessage).toContain('.agent-hub/rules/terse.md');
    expect(onSessionStarted).toHaveBeenCalledWith({ id: 's1', agent_id: 'dev' });
  });

  it('hides Propose to project without an agent to run it', async () => {
    const tree = await mount([], [personal('r1')]);
    expect(hasId(tree, 'personal-rule-propose-r1')).toBe(false);
    expect(hasId(tree, 'rules-propose-unavailable')).toBe(true);
  });

  it('tests a path against the rules', async () => {
    const tree = await mount([], []);
    await act(async () => {
      byId(tree, 'rules-test-path').props.onChangeText('src/a.tsx');
    });
    t.api.matchProjectRules.mockResolvedValue({
      project_id: 'proj',
      session_id: null,
      path: 'src/a.tsx',
      rules: [
        {
          name: 'style/react',
          source: 'agent-hub',
          path: '',
          mode: 'auto',
          reason: 'glob',
          glob: '*.tsx',
          bytes: 10,
        },
      ],
    });
    await press(tree, 'rules-test-run');
    expect(t.api.matchProjectRules).toHaveBeenCalledWith('proj', 'src/a.tsx');
    expect(textOf(byId(tree, 'rules-test-match-style/react'))).toContain('matches *.tsx');
  });
});
