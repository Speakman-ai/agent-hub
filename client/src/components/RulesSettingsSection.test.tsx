import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import {
  PERSONAL_RULE_MAX_BODY_BYTES,
  type PersonalRule,
  type ProjectRuleSummary,
} from '@shared/utils/projectRules';
import RulesSettingsSection, { alwaysOnBytes, proposeAgentIdFor } from './RulesSettingsSection';
import { api } from '../utils/api';

(vi as any).mock('../utils/api.js', () => ({
  api: {
    getProjectRules: vi.fn(),
    getProjectRule: vi.fn(),
    matchProjectRules: vi.fn(),
    listPersonalRules: vi.fn(),
    createPersonalRule: vi.fn(),
    updatePersonalRule: vi.fn(),
    deletePersonalRule: vi.fn(),
    createSession: vi.fn(),
  },
}));

const m = vi.mocked(api);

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
    name: `rule-${id}`,
    description: null,
    globs: [],
    alwaysApply: false,
    mode: 'manual',
    body: 'Be terse.',
    enabled: true,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    ...extra,
  };
}

function setup(rules: ProjectRuleSummary[] = [], mine: PersonalRule[] = []) {
  m.getProjectRules.mockResolvedValue({
    project_id: 'proj',
    session_id: null,
    rules,
    errors: [],
  });
  m.listPersonalRules.mockResolvedValue({ rules: mine });
}

describe('RulesSettingsSection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('lists committed rules with source, mode, size and parse errors, and shows a body', async () => {
    setup([
      committed('style/react', { globs: ['*.tsx'], mode: 'auto', bytes: 2048 }),
      committed('bad', { parseError: 'Invalid frontmatter: bad indent' }),
      committed('CLAUDE.md', { source: 'claude-md', path: 'CLAUDE.md', mode: 'always' }),
    ]);
    m.getProjectRule.mockResolvedValue({
      project_id: 'proj',
      session_id: null,
      rule: { ...committed('style/react'), body: 'Use hooks.' },
    });
    render(<RulesSettingsSection projectId="proj" />);

    const row = await screen.findByTestId('rules-committed-row-style/react');
    expect(row).toHaveTextContent('.agent-hub/rules/style/react.md');
    expect(row).toHaveTextContent('Auto-attached');
    expect(row).toHaveTextContent('2 KB');
    expect(row).toHaveTextContent('*.tsx');
    expect(screen.getByTestId('rules-committed-row-bad')).toHaveTextContent(
      'Invalid frontmatter: bad indent. Loaded as manual.',
    );
    expect(screen.getByTestId('rules-committed-row-CLAUDE.md')).toHaveTextContent('Always');

    fireEvent.click(screen.getByTestId('rules-view-style/react'));
    expect(await screen.findByTestId('rules-body-style/react')).toHaveTextContent('Use hooks.');
    expect(m.getProjectRule).toHaveBeenCalledWith('proj', 'style/react');
  });

  it('loads bodies of rules named like Object prototype members', async () => {
    setup([committed('constructor'), committed('__proto__'), committed('toString')]);
    m.getProjectRule.mockImplementation(async (_p, name) => ({
      project_id: 'proj',
      session_id: null,
      rule: { ...committed(name), body: `Body of ${name}` },
    }));
    render(<RulesSettingsSection projectId="proj" />);
    for (const name of ['constructor', '__proto__', 'toString']) {
      fireEvent.click(await screen.findByTestId(`rules-view-${name}`));
      expect(await screen.findByTestId(`rules-body-${name}`)).toHaveTextContent(`Body of ${name}`);
    }
    expect(m.getProjectRule).toHaveBeenCalledTimes(3);
  });

  it('shows each list error in place when a load call throws instead of rejecting', async () => {
    m.getProjectRules.mockImplementation(() => {
      throw new Error('rules exploded');
    });
    m.listPersonalRules.mockRejectedValue(new Error('personal failed'));
    render(<RulesSettingsSection projectId="proj" />);
    expect(await screen.findByTestId('rules-committed-error')).toHaveTextContent('rules exploded');
    expect(screen.getByTestId('rules-personal-error')).toHaveTextContent('personal failed');
  });

  it('shows the always-on total and warns past 12 KB', async () => {
    setup(
      [committed('big', { mode: 'always', alwaysApply: true, bytes: 10 * 1024 })],
      [personal('a', { mode: 'always', alwaysApply: true, body: 'x'.repeat(3 * 1024) })],
    );
    render(<RulesSettingsSection projectId="proj" />);
    const total = await screen.findByTestId('rules-always-total');
    expect(total).toHaveTextContent('13 KB of the 12 KB budget');
    expect(screen.getByTestId('rules-always-warning')).toBeInTheDocument();
  });

  it('creates a personal rule, showing the mode its fields give it', async () => {
    setup();
    const created = personal('new', { name: 'ts', globs: ['*.ts'], mode: 'auto' });
    m.createPersonalRule.mockResolvedValue(created);
    render(<RulesSettingsSection projectId="proj" />);

    fireEvent.click(await screen.findByTestId('personal-rule-new'));
    const mode = screen.getByTestId('personal-rule-mode');
    expect(mode).toHaveTextContent('Manual');
    fireEvent.change(screen.getByLabelText('Rule description'), {
      target: { value: 'TypeScript style' },
    });
    expect(mode).toHaveTextContent('Agent requested');
    fireEvent.change(screen.getByLabelText('Rule globs'), { target: { value: '*.ts' } });
    expect(mode).toHaveTextContent('Auto-attached');
    fireEvent.click(screen.getByLabelText('Always apply'));
    expect(mode).toHaveTextContent('Always');
    fireEvent.click(screen.getByLabelText('Always apply'));

    fireEvent.change(screen.getByLabelText('Rule name'), { target: { value: 'ts' } });
    fireEvent.change(screen.getByLabelText('Rule scope'), { target: { value: 'all' } });
    fireEvent.change(screen.getByLabelText('Rule text'), { target: { value: 'Strict types.' } });
    fireEvent.click(screen.getByTestId('personal-rule-save'));

    await waitFor(() =>
      expect(m.createPersonalRule).toHaveBeenCalledWith('proj', {
        name: 'ts',
        description: 'TypeScript style',
        globs: '*.ts',
        alwaysApply: false,
        body: 'Strict types.',
        projectId: null,
      }),
    );
    expect(await screen.findByTestId('personal-rule-row-new')).toHaveTextContent('ts');
    expect(screen.queryByTestId('personal-rule-form')).not.toBeInTheDocument();
  });

  it('refuses a body over the 32 KB cap', async () => {
    setup();
    render(<RulesSettingsSection projectId="proj" />);
    fireEvent.click(await screen.findByTestId('personal-rule-new'));
    fireEvent.change(screen.getByLabelText('Rule name'), { target: { value: 'big' } });
    // 3-byte characters: the cap counts UTF-8 bytes, not characters.
    fireEvent.change(screen.getByLabelText('Rule text'), {
      target: { value: '€'.repeat(PERSONAL_RULE_MAX_BODY_BYTES / 3 + 1) },
    });
    expect(screen.getByTestId('personal-rule-size')).toHaveTextContent('Shorten the text');
    expect(screen.getByTestId('personal-rule-save')).toBeDisabled();
  });

  it('locks the section while a save is in flight, so no draft is lost when it lands', async () => {
    const a = personal('a');
    const b = personal('b');
    setup([], [a, b]);
    let finish: (rule: PersonalRule) => void = () => {};
    m.updatePersonalRule.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    render(<RulesSettingsSection projectId="proj" />);

    fireEvent.click(await screen.findByTestId('personal-rule-edit-a'));
    fireEvent.change(screen.getByLabelText('Rule text'), { target: { value: 'A edited' } });
    fireEvent.click(screen.getByTestId('personal-rule-save'));

    await waitFor(() => expect(screen.getByLabelText('Rule text')).toBeDisabled());
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    expect(screen.getByTestId('personal-rule-edit-b')).toBeDisabled();
    expect(screen.getByTestId('personal-rule-delete-a')).toBeDisabled();
    expect(screen.getByLabelText('Enable rule-a')).toBeDisabled();
    // A click on B's Edit during the save does nothing: A's form stays open.
    fireEvent.click(screen.getByTestId('personal-rule-edit-b'));
    expect(screen.getByLabelText('Rule text')).toHaveValue('A edited');

    finish({ ...a, body: 'A edited' });
    await waitFor(() => expect(screen.queryByTestId('personal-rule-form')).not.toBeInTheDocument());

    fireEvent.click(screen.getByTestId('personal-rule-edit-b'));
    fireEvent.change(screen.getByLabelText('Rule text'), { target: { value: 'B draft' } });
    expect(screen.getByLabelText('Rule text')).not.toBeDisabled();
    expect(screen.getByLabelText('Rule text')).toHaveValue('B draft');
  });

  it('closes the form when the rule it edits is deleted', async () => {
    setup([], [personal('a')]);
    m.deletePersonalRule.mockResolvedValue(undefined);
    render(<RulesSettingsSection projectId="proj" />);
    fireEvent.click(await screen.findByTestId('personal-rule-edit-a'));
    fireEvent.click(screen.getByTestId('personal-rule-delete-a'));
    fireEvent.click(screen.getByTestId('personal-rule-delete-a'));
    await waitFor(() => expect(screen.queryByTestId('personal-rule-form')).not.toBeInTheDocument());
  });

  it('edits, toggles and deletes a personal rule', async () => {
    const rule = personal('r1', { projectId: null });
    setup([], [rule]);
    m.updatePersonalRule.mockImplementation(
      async (_p, _id, patch) => ({ ...rule, ...patch }) as any,
    );
    m.deletePersonalRule.mockResolvedValue(undefined);
    render(<RulesSettingsSection projectId="proj" />);

    const row = await screen.findByTestId('personal-rule-row-r1');
    expect(row).toHaveTextContent('All my projects');
    fireEvent.click(within(row).getByLabelText('Enable rule-r1'));
    await waitFor(() =>
      expect(m.updatePersonalRule).toHaveBeenCalledWith('proj', 'r1', { enabled: false }),
    );

    fireEvent.click(screen.getByTestId('personal-rule-edit-r1'));
    expect(screen.getByLabelText('Rule scope')).toBeDisabled();
    expect(screen.getByLabelText('Rule scope')).toHaveValue('all');
    fireEvent.change(screen.getByLabelText('Rule text'), { target: { value: 'Be brief.' } });
    fireEvent.click(screen.getByTestId('personal-rule-save'));
    await waitFor(() =>
      expect(m.updatePersonalRule).toHaveBeenLastCalledWith(
        'proj',
        'r1',
        expect.objectContaining({ body: 'Be brief.', name: 'rule-r1' }),
      ),
    );

    fireEvent.click(screen.getByTestId('personal-rule-delete-r1'));
    expect(m.deletePersonalRule).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('personal-rule-delete-r1'));
    await waitFor(() => expect(m.deletePersonalRule).toHaveBeenCalledWith('proj', 'r1'));
    await waitFor(() =>
      expect(screen.queryByTestId('personal-rule-row-r1')).not.toBeInTheDocument(),
    );
  });

  it('tests a path against the server matcher', async () => {
    setup();
    m.matchProjectRules.mockResolvedValue({
      project_id: 'proj',
      session_id: null,
      path: 'client/src/App.tsx',
      rules: [
        {
          name: 'style/react',
          source: 'agent-hub',
          path: '.agent-hub/rules/style/react.md',
          mode: 'auto',
          reason: 'glob',
          glob: '*.tsx',
          bytes: 50,
        },
        {
          name: 'personal:terse',
          source: 'personal',
          path: '',
          mode: 'always',
          reason: 'always',
          glob: null,
          bytes: 9,
        },
      ],
    });
    render(<RulesSettingsSection projectId="proj" />);
    fireEvent.change(await screen.findByTestId('rules-test-path'), {
      target: { value: ' client/src/App.tsx ' },
    });
    fireEvent.click(screen.getByTestId('rules-test-run'));
    expect(await screen.findByTestId('rules-test-match-style/react')).toHaveTextContent(
      'matches *.tsx',
    );
    expect(screen.getByTestId('rules-test-match-personal:terse')).toHaveTextContent(
      'always applies, Personal',
    );
    expect(m.matchProjectRules).toHaveBeenCalledWith('proj', 'client/src/App.tsx');
  });

  it('proposes a personal rule through a new Build session and opens it', async () => {
    const rule = personal('r1', {
      name: 'terse',
      description: 'Commit style',
      globs: ['*.md'],
      mode: 'auto',
      body: 'Short commits.',
    });
    setup([], [rule]);
    const session = { id: 's9', agent_id: 'dev' };
    m.createSession.mockResolvedValue(session as any);
    const onSessionStarted = vi.fn();
    render(
      <RulesSettingsSection
        projectId="proj"
        proposeAgentId="dev"
        onSessionStarted={onSessionStarted}
      />,
    );
    fireEvent.click(await screen.findByTestId('personal-rule-propose-r1'));
    await waitFor(() => expect(onSessionStarted).toHaveBeenCalledWith(session));
    const [agentId, name, opts] = m.createSession.mock.calls[0];
    expect(agentId).toBe('dev');
    expect(name).toBe('Add rule terse');
    expect(opts?.autoStart).toBe(true);
    expect(opts?.buildMode).toBe(true);
    expect(opts?.seedMessage).toContain('.agent-hub/rules/terse.md');
    expect(opts?.seedMessage).toContain(
      '---\ndescription: "Commit style"\nglobs:\n  - "*.md"\nalwaysApply: false\n---\nShort commits.',
    );
  });

  it('hides Propose to project without an agent to run it', async () => {
    setup([], [personal('r1')]);
    render(<RulesSettingsSection projectId="proj" />);
    await screen.findByTestId('personal-rule-row-r1');
    expect(screen.queryByTestId('personal-rule-propose-r1')).not.toBeInTheDocument();
    expect(screen.getByTestId('rules-propose-unavailable')).toBeInTheDocument();
  });
});

describe('alwaysOnBytes', () => {
  it('counts a same-named personal rule once, preferring the project one', () => {
    const total = alwaysOnBytes(
      [committed('a', { mode: 'always', bytes: 10 })],
      [
        personal('all', { name: 'x', projectId: null, mode: 'always', body: 'aaaa' }),
        personal('proj', { name: 'x', projectId: 'proj', mode: 'manual', body: 'bb' }),
        personal('off', { name: 'y', mode: 'always', enabled: false, body: 'cccc' }),
      ],
    );
    expect(total).toBe(10);
  });
});

describe('proposeAgentIdFor', () => {
  it('prefers the dev agent', () => {
    expect(
      proposeAgentIdFor({
        agents: [
          { id: 'qa', role: 'qa' },
          { id: 'x', role: 'designer' },
          { id: 'd', role: 'dev' },
        ],
      }),
    ).toBe('d');
  });

  it('falls back to a building agent, never QA, reviewer or docs', () => {
    expect(
      proposeAgentIdFor({
        agents: [
          { id: 'qa', role: 'qa' },
          { id: 'rev', role: 'reviewer' },
          { id: 'doc', role: 'docs' },
          { id: 'b', role: null },
        ],
      }),
    ).toBe('b');
    expect(proposeAgentIdFor({ agents: [{ id: 'qa', role: 'QA' }] })).toBeNull();
    expect(proposeAgentIdFor({ agents: [] })).toBeNull();
    expect(proposeAgentIdFor(null)).toBeNull();
  });

  it('offers nothing on a workflow project, which has no Build sessions', () => {
    expect(proposeAgentIdFor({ mode: 'workflow', agents: [{ id: 'd', role: 'dev' }] })).toBeNull();
  });
});
