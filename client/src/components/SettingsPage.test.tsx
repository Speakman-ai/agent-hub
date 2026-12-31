import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, waitFor, fireEvent, within } from '@testing-library/react';
import RealSettingsPage, {
  GeneralSection,
  ProjectsSection as RealProjectsSection,
  AgentConfigSection,
} from './SettingsPage';
import ProjectMenuPage from './ProjectMenuPage';
import { api } from '../utils/api';

(vi as any).mock('../utils/api.js', () => ({
  api: {
    getConfig: vi.fn(),
    updateConfig: vi.fn(),
    get: vi.fn(),
    getModelConfig: vi.fn(),
    updateProject: vi.fn().mockResolvedValue({ ok: true } as any),
    getFindingCheckSettings: vi.fn().mockResolvedValue({ threshold: 3 }),
    setFindingCheckThreshold: vi.fn().mockResolvedValue({ threshold: 3 }),
    deleteProject: vi.fn().mockResolvedValue({ ok: true } as any),
    getAgents: vi.fn(),
    updateAgent: vi.fn(),
    getProjectSecrets: vi.fn().mockResolvedValue({ secrets: {} }),
    // The project page's Rules section loads both lists on mount.
    getProjectRules: vi.fn().mockResolvedValue({
      project_id: 'p',
      session_id: null,
      rules: [],
      errors: [],
    }),
    listPersonalRules: vi.fn().mockResolvedValue({ rules: [] }),
    // Pulled in by the embedded <ProjectDefaultAutomationSection> now mounted
    // on the project settings page; resolve to "no preference" so its mount
    // effect doesn't throw.
    getProjectUserSettings: vi.fn().mockResolvedValue({ defaultFinalizeAutomation: null }),
    updateProjectUserSettings: vi.fn().mockResolvedValue({ defaultFinalizeAutomation: null }),
    getReleaseNotificationSettings: vi.fn().mockResolvedValue({
      projectId: 'p1',
      releaseDigestPrompt: 'Write a concise customer-facing release digest.',
      defaultReleaseDigestPrompt: 'Write a concise customer-facing release digest.',
      isDefault: true,
      promptMaxLength: 4000,
      factBoundedSystemTemplate: 'Ground every claim in release facts.',
      updatedBy: null,
      updatedAt: null,
    }),
    updateReleaseNotificationSettings: vi.fn().mockResolvedValue({
      projectId: 'p1',
      releaseDigestPrompt: 'Write a concise customer-facing release digest.',
      defaultReleaseDigestPrompt: 'Write a concise customer-facing release digest.',
      isDefault: true,
      promptMaxLength: 4000,
      factBoundedSystemTemplate: 'Ground every claim in release facts.',
      updatedBy: null,
      updatedAt: null,
    }),
    getInfraAlertRouting: vi.fn().mockResolvedValue({ routing: [] }),
    listInfraAlertRules: vi.fn().mockResolvedValue({ rules: [] }),
    getProject: vi.fn().mockResolvedValue({ id: 'p1' }),
    getSignalOwners: vi.fn().mockResolvedValue({ owners: [], current: null, canChange: true }),
    getEpics: vi.fn().mockResolvedValue([]),
    updateInfraAlertRouting: vi.fn().mockResolvedValue({ routing: [] }),
    resetReleaseNotificationSettings: vi.fn().mockResolvedValue({
      projectId: 'p1',
      releaseDigestPrompt: 'Write a concise customer-facing release digest.',
      defaultReleaseDigestPrompt: 'Write a concise customer-facing release digest.',
      isDefault: true,
      promptMaxLength: 4000,
      factBoundedSystemTemplate: 'Ground every claim in release facts.',
      updatedBy: null,
      updatedAt: null,
    }),
    getMyAgentModelOverrides: vi.fn().mockResolvedValue({ agentModelOverrides: {} }),
    putMyAgentModelOverride: vi.fn((id: any, body: any) =>
      Promise.resolve({ agentModelOverrides: { [id]: body.model } }),
    ),
    deleteMyAgentModelOverride: vi.fn().mockResolvedValue({ agentModelOverrides: {} }),
    getMyAgentEngineOverrides: vi.fn().mockResolvedValue({ agentEngineOverrides: {} }),
    putMyAgentEngineOverride: vi.fn((id: any, body: any) =>
      Promise.resolve({ agentEngineOverrides: { [id]: { engine: body.engine } } }),
    ),
    deleteMyAgentEngineOverride: vi.fn().mockResolvedValue({ agentEngineOverrides: {} }),
    getSkills: vi.fn().mockResolvedValue([]),
    getContext: vi.fn().mockResolvedValue({}),
    saveContext: vi.fn().mockResolvedValue({ ok: true }),
    getGlobalSkills: vi.fn().mockResolvedValue([]),
    getGlobalSkill: vi.fn().mockResolvedValue({ content: '' }),
    createGlobalSkill: vi.fn().mockResolvedValue({ id: 'new-skill' }),
    updateGlobalSkill: vi.fn().mockResolvedValue({ id: 'skill' }),
    deleteGlobalSkill: vi.fn().mockResolvedValue({ ok: true }),
    getNotificationPreferences: vi
      .fn()
      .mockResolvedValue({ channels: [], sections: [], categories: [] }),
    updateNotificationPreferences: vi.fn(),
  },
}));

// Role gating helpers — `hasRole` is read at render-time to filter the
// settings sidebar. Default to Admin so the existing tests (which don't
// care about the role) keep seeing every tab; individual role-gating
// tests below override via `vi.mocked(hasRole).mockReturnValueOnce(...)`.
(vi as any).mock('../utils/auth.js', async () => {
  const actual = await vi.importActual('../utils/auth.js');
  return {
    ...actual,
    hasRole: vi.fn(() => true),
    getUserRole: vi.fn(() => 'Admin'),
    // Default to false (cloud/JWT mode); local-mode tests override below.
    isLocalBundledDeployment: vi.fn(() => false),
  };
});

// `OrganizationsSection` calls into `utils/orgs.js` at render time.
// Mock the surface it touches so the focused tests below don't depend on
// localStorage / Electron file storage / live server fetches.
(vi as any).mock('../utils/orgs.js', async () => {
  const actual = await vi.importActual('../utils/orgs.js');
  return {
    ...actual,
    getOrgs: vi.fn(() => ({
      orgs: [{ id: 'default', name: 'Personal', mode: 'local', color: '#6366f1' }],
      activeOrgId: 'default',
    })),
    fetchOrgs: vi.fn(async () => ({
      orgs: [{ id: 'default', name: 'Personal', mode: 'local', color: '#6366f1' }],
      activeOrgId: 'default',
    })),
    getActiveOrg: vi.fn(() => ({ id: 'default', name: 'Personal', mode: 'local' })),
    createOrg: vi.fn(),
    updateOrg: vi.fn(),
    deleteOrg: vi.fn(),
    switchOrg: vi.fn(),
  };
});

// Most tests here follow no links; those that do pass their own `onNavigate`.
const SettingsPage = (props: any) => <RealSettingsPage onNavigate={() => {}} {...props} />;
const ProjectsSection = (props: any) => <RealProjectsSection onNavigate={() => {}} {...props} />;

describe('SettingsPage — tab labels', () => {
  beforeEach(() => {
    (api.getConfig as any).mockResolvedValue({
      claudeBin: '/bin/claude',
      cursorBin: '/bin/cursor',
      defaultModel: 'claude-opus-4-8',
      defaultCwd: '/tmp',
      port: 3051,
      publicUrl: '',
      anthropicApiKeySet: false,
      _file: {},
    });
    (api.get as any).mockResolvedValue({});
    (api.getModelConfig as any).mockResolvedValue({
      defaultModel: 'claude-opus-4-8',
      engineDefaultModels: {},
      engineValidModels: { 'claude-code': ['claude-opus-4-8'] },
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
    window.history.replaceState(null, '', '/');
  });

  it('points to Account and completes guidance when Account opens', async () => {
    const dismiss = vi.fn();
    const view = render(
      <SettingsPage projects={[]} agents={[]} showAiSignInGuide onDismissAiSignInGuide={dismiss} />,
    );
    const hints = await view.findAllByText('Choose Account to sign in with your AI credentials.');
    expect(hints.length).toBeGreaterThan(0);
    fireEvent.click(view.getAllByRole('button', { name: 'Account' })[0]);
    await waitFor(() => expect(dismiss).toHaveBeenCalled());
  });

  it('allows dismissal without navigating away from General', async () => {
    const dismiss = vi.fn();
    const view = render(
      <SettingsPage projects={[]} agents={[]} showAiSignInGuide onDismissAiSignInGuide={dismiss} />,
    );
    fireEvent.click((await view.findAllByRole('button', { name: 'Dismiss AI sign-in guide' }))[0]);
    expect(dismiss).toHaveBeenCalledOnce();
    expect(view.getAllByRole('button', { name: 'General' })[0]).toHaveAttribute(
      'aria-current',
      'page',
    );
  });

  it('does not expose a Workspace sidebar link named Integrations', async () => {
    const { queryByRole, findByRole } = render(
      <SettingsPage projects={[]} agents={[]} onAgentsChange={() => {}} />,
    );
    await findByRole('button', { name: /^General$/ });
    expect(queryByRole('button', { name: /^Integrations$/ })).toBeNull();
  });

  it('lands the legacy Settings → Integrations deep link on General', async () => {
    // The Integrations tab is gone; the old `?tab=integrations` link must
    // land on General rather than bouncing to the removed `skills:mcp`.
    const onNavigate = vi.fn();
    const { findByRole } = render(
      <SettingsPage
        projects={[]}
        agents={[]}
        onAgentsChange={() => {}}
        initialTab="integrations"
        onNavigate={onNavigate}
      />,
    );
    expect(await findByRole('button', { name: /^General$/ })).toBeTruthy();
    expect(onNavigate!).not.toHaveBeenCalledWith('skills:mcp');
  });

  it('no longer exposes Preview or Finalize tabs (moved to per-project sidebar)', async () => {
    // Preview and Finalize configuration moved out of Settings and into the
    // per-project sidebar as "Previews" and "Finalize CI". Guard against the tabs
    // accidentally reappearing here.
    const { findByRole, queryByRole } = render(
      <SettingsPage projects={[]} agents={[]} onAgentsChange={() => {}} />,
    );
    // Wait for the settings nav to render before asserting absence.
    expect(await findByRole('button', { name: /^General$/ })).toBeTruthy();
    expect(queryByRole('button', { name: /^Preview$/ })).toBeNull();
    expect(queryByRole('button', { name: /^Finalize$/ })).toBeNull();
  });

  it('no longer exposes Tool Errors or Slack settings tabs', async () => {
    const { findByRole, queryByRole } = render(
      <SettingsPage projects={[]} agents={[]} onAgentsChange={() => {}} />,
    );
    expect(await findByRole('button', { name: /^General$/ })).toBeTruthy();
    expect(queryByRole('button', { name: /^Tool Errors$/ })).toBeNull();
    expect(queryByRole('button', { name: /^Slack$/ })).toBeNull();
  });

  it('maps retired Slack and Tool Errors deep-links onto General', async () => {
    const { findByRole } = render(
      <SettingsPage projects={[]} agents={[]} onAgentsChange={() => {}} initialTab="tool-errors" />,
    );
    expect(await findByRole('button', { name: /^General$/ })).toHaveAttribute(
      'aria-current',
      'page',
    );
  });

  it('labels the host-wide Gemini key tab "Global API Keys"', async () => {
    // Per-account Claude/Cursor/Codex auth now lives on Settings → Account.
    // The only host-wide AI credential left is the Gemini API key (used for
    // wiki embeddings / memory RAG), so the tab is labeled "Global API Keys".
    const { findByText, queryByRole, queryByText } = render(
      <SettingsPage projects={[]} agents={[]} onAgentsChange={() => {}} />,
    );

    expect(await findByText('Global API Keys')).toBeTruthy();
    // The old combined-auth labels are gone — guard against regression.
    expect(queryByText('Global AI Authentication')).toBeNull();
    expect(queryByText('AI Authentication')).toBeNull();
    // Regression guard: don't accidentally render a tab labeled just "Auth".
    expect(queryByRole('button', { name: /^Auth$/ })).toBeNull();
  });

  it('hides reviewer-role agents from project Agents settings', async () => {
    const agents = [
      {
        id: 'agent-dev',
        name: 'Agent Hub Dev',
        role: 'lead',
        engine: 'claude-code',
        model: 'claude-opus-4-8',
        color: '#22c55e',
        active: true,
        projectId: 'p1',
      },
      {
        id: 'agent-reviewer',
        name: 'agent-hub Reviewer',
        role: 'reviewer',
        engine: 'claude-code',
        model: 'claude-sonnet-4-20250514',
        color: '#a855f7',
        active: true,
        projectId: 'p1',
      },
    ];

    const { findByText, queryByText } = render(
      <AgentConfigSection
        projects={[{ id: 'p1', name: 'Acme', cwd: '/tmp', agents: [] }]}
        agents={agents}
        projectId="p1"
        onAgentsChange={() => {}}
      />,
    );

    expect(await findByText('Agent Hub Dev')).toBeTruthy();
    expect(queryByText('agent-hub Reviewer')).toBeNull();
    expect(queryByText('agent-reviewer')).toBeNull();
  });
});

describe('AgentConfigSection browser tools toggle', () => {
  it('shows the project default and saves the agent setting', async () => {
    vi.mocked(api.getModelConfig).mockResolvedValue({
      engineValidModels: { 'claude-code': [] },
      engineDefaultModels: {},
    } as any);
    vi.mocked(api.updateAgent).mockResolvedValue({ id: 'p1-qa' } as any);
    const { findByText, findByTestId, getByText } = render(
      <AgentConfigSection
        projects={[
          { id: 'p1', name: 'Acme', cwd: '/tmp', agents: [], browserToolsDefaultEnabled: false },
        ]}
        agents={[
          { id: 'p1-qa', name: 'Acme QA', role: 'qa', engine: 'claude-code', projectId: 'p1' },
        ]}
        projectId="p1"
        onAgentsChange={() => {}}
      />,
    );
    fireEvent.click(await findByText('Acme QA'));
    const toggle = await findByTestId('agent-browser-tools-toggle');
    expect(toggle.textContent).toBe('OFF');
    fireEvent.click(toggle);
    expect(toggle.textContent).toBe('ON');
    fireEvent.click(getByText('Save'));
    await waitFor(() =>
      expect(api.updateAgent).toHaveBeenCalledWith(
        'p1-qa',
        expect.objectContaining({ browserToolsEnabled: true }),
      ),
    );
  });
});

/**
 * Role-gated visibility of the host-wide "Gemini API Key" tab.
 *
 * The tab writes to `~/.agent-hub/data/config.json` — a host-wide credential
 * file — so only Admin/Owner users can act on it. Regular users manage their
 * own per-user CLI creds on Settings → Account. Hiding the tab from non-Admins
 * eliminates the long-standing "two places to enter auth" confusion.
 *
 * Server-side enforcement of the underlying permissions is unchanged; this
 * is purely a UX gate, so we only need to verify the client-side filter.
 */
describe('SettingsPage — Gemini API Key tab role gating', () => {
  beforeEach(async () => {
    (api.getConfig as any).mockResolvedValue({
      claudeBin: '/bin/claude',
      cursorBin: '/bin/cursor',
      defaultModel: 'claude-opus-4-8',
      defaultCwd: '/tmp',
      port: 3051,
      publicUrl: '',

      _file: {},
    });
    (api.get as any).mockResolvedValue({});
    (api.getModelConfig as any).mockResolvedValue({
      defaultModel: 'claude-opus-4-8',
      engineDefaultModels: {},
      engineValidModels: { 'claude-code': ['claude-opus-4-8'] },
    });
    const { hasRole, isLocalBundledDeployment } = await import('../utils/auth.js');
    // Reset to default (Admin sees everything, not local mode) before each
    // test — individual tests override below.
    vi.mocked(hasRole).mockImplementation(() => true);
    vi.mocked(isLocalBundledDeployment).mockImplementation(() => false);
  });

  afterEach(() => {
    vi.clearAllMocks();
    window.history.replaceState(null, '', '/');
  });

  it('renders the tab for Admin/Owner users', async () => {
    const { hasRole } = await import('../utils/auth.js');
    vi.mocked(hasRole).mockImplementation((min: any) => min === 'Admin');

    const { findByText } = render(
      <SettingsPage projects={[]} agents={[]} onAgentsChange={() => {}} />,
    );

    expect(await findByText('Global API Keys')).toBeTruthy();
  });

  it('hides the tab from non-Admin users', async () => {
    const { hasRole } = await import('../utils/auth.js');
    // Plain User role — hasRole('Admin') returns false.
    vi.mocked(hasRole).mockImplementation(() => false);

    const { queryByText, findAllByText } = render(
      <SettingsPage projects={[]} agents={[]} onAgentsChange={() => {}} />,
    );

    // Wait for the page to settle — `General` is in both the desktop
    // sidebar and the mobile drawer, so we wait for the multi-match form.
    await findAllByText('General');

    expect(queryByText('Global API Keys')).toBeNull();
    // And the old combined-auth name doesn't sneak back either.
    expect(queryByText('Global AI Authentication')).toBeNull();
  });

  it('redirects a non-Admin who deep-links to the gated tab back to Account', async () => {
    const { hasRole } = await import('../utils/auth.js');
    vi.mocked(hasRole).mockImplementation(() => false);

    // initialTab = 'claude-auth' simulates a saved bookmark / shared URL.
    // The redirect effect should push them to 'account' before render.
    const { queryByText, getAllByText } = render(
      <SettingsPage projects={[]} agents={[]} onAgentsChange={() => {}} initialTab="claude-auth" />,
    );

    // `getAllByText` throws if not found — this assertion actually fails
    // when the redirect doesn't fire (unlike a Promise-wrapped findAllByText).
    await waitFor(() => {
      expect(getAllByText('Account').length).toBeGreaterThan(0);
    });
    // The gated panel never rendered.
    expect(queryByText('Global API Keys')).toBeNull();
  });

  it('does not render the host-wide Gemini panel for non-Admin even if tab state somehow lands on claude-auth', async () => {
    // Belt-and-suspenders: the role check on the render switch should
    // also short-circuit, so even a brief tick where `tab === 'claude-auth'`
    // before the redirect effect runs won't expose the host-wide panel.
    const { hasRole } = await import('../utils/auth.js');
    vi.mocked(hasRole).mockImplementation(() => false);

    const { queryByText, findAllByText } = render(
      <SettingsPage projects={[]} agents={[]} onAgentsChange={() => {}} initialTab="claude-auth" />,
    );

    // Wait for first render to flush — `General` is in both the desktop
    // sidebar and the mobile drawer.
    await findAllByText('General');
    // The gated tab renders only <GeminiAuthSection />. Its distinctive
    // heading is a reliable signal that the panel rendered.
    expect(queryByText('Gemini CLI Authentication')).toBeNull();
  });

  it('shows the tab in local-bundled mode (no JWT / activeOrgIsLocal=true)', async () => {
    // Regression guard for Electron / single-user self-host: when the
    // server returns activeOrgIsLocal=true it never issues a JWT, so
    // hasRole() returns false. The tab must still appear because local-mode
    // users own the host and need to configure claudeBin / cursorBin.
    const { hasRole, isLocalBundledDeployment } = await import('../utils/auth.js');
    vi.mocked(hasRole).mockImplementation(() => false); // no JWT → no role
    vi.mocked(isLocalBundledDeployment).mockImplementation(() => true); // local-mode

    const { findByText } = render(
      <SettingsPage projects={[]} agents={[]} onAgentsChange={() => {}} />,
    );

    expect(await findByText('Global API Keys')).toBeTruthy();
  });
});

describe('GeneralSection — CLI binary paths', () => {
  beforeEach(() => {
    (api.getConfig as any).mockResolvedValue({
      claudeBin: '/usr/bin/claude',
      cursorBin: '/home/agenthub/.local/bin/agent',
      geminiBin: '/usr/local/bin/gemini',
      codexBin: '/usr/local/bin/codex',
      port: 3051,
      defaultCwd: '/tmp',
      publicUrl: '',

      _file: {},
    });
    (api.updateConfig as any).mockResolvedValue({ ok: true } as any);
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    delete (window as any).electronAPI;
  });

  it('shows desktop PATH hint when running inside Electron', async () => {
    window.electronAPI = { isElectron: true };
    const { getByText } = render(<GeneralSection machine />);
    await waitFor(() => {
      expect(getByText(/Desktop app:/)).toBeTruthy();
    });
  });

  it('links to the versioned Apple Silicon DMG by default, with Intel as a secondary link', async () => {
    vi.stubEnv('VITE_RELEASE_BUCKET_BASE', 'https://releases.example.test');
    vi.stubEnv('VITE_APP_VERSION', '2.31.41');

    const { findByRole } = render(<GeneralSection machine />);
    const primary = await findByRole('link', { name: /Download for Apple Silicon/ });
    expect(primary).toHaveAttribute(
      'href',
      'https://releases.example.test/v2.31.41/Agent%20Hub-2.31.41-arm64.dmg',
    );

    const intel = await findByRole('link', { name: /Intel Mac build/ });
    expect(intel).toHaveAttribute(
      'href',
      'https://releases.example.test/v2.31.41/Agent%20Hub-2.31.41.dmg',
    );
  });

  it('renders a cursorBin input pre-populated from config', async () => {
    const { findByDisplayValue, getByText } = render(<GeneralSection machine />);
    // Section label visible alongside the claude/gemini ones
    await waitFor(() => expect(getByText('Cursor Agent CLI')).toBeTruthy());
    // Input is wired to the loaded config value
    expect(await findByDisplayValue('/home/agenthub/.local/bin/agent')).toBeTruthy();
  });

  it('sends cursorBin in the updateConfig payload when saved', async () => {
    const { findByDisplayValue, getByText } = render(<GeneralSection machine />);

    const cursorInput = await findByDisplayValue('/home/agenthub/.local/bin/agent');
    fireEvent.change(cursorInput, { target: { value: '/usr/local/bin/agent' } } as any);

    fireEvent.click(getByText('Save' as any));

    await waitFor(() => {
      expect(api.updateConfig).toHaveBeenCalledWith(
        expect.objectContaining({ cursorBin: '/usr/local/bin/agent' }),
      );
    });
  });

  it('renders a codexBin input pre-populated from config', async () => {
    const { findByDisplayValue, getByText } = render(<GeneralSection machine />);
    await waitFor(() => expect(getByText('Codex CLI')).toBeTruthy());
    expect(await findByDisplayValue('/usr/local/bin/codex')).toBeTruthy();
  });

  it('sends codexBin in the updateConfig payload when saved', async () => {
    const { findByDisplayValue, getByText } = render(<GeneralSection machine />);

    const codexInput = await findByDisplayValue('/usr/local/bin/codex');
    fireEvent.change(codexInput, { target: { value: '/opt/codex/bin/codex' } } as any);

    fireEvent.click(getByText('Save' as any));

    await waitFor(() => {
      expect(api.updateConfig).toHaveBeenCalledWith(
        expect.objectContaining({ codexBin: '/opt/codex/bin/codex' }),
      );
    });
  });
});

/**
 * Sidebar navigation regression — replaces the old horizontal tab strip.
 *
 * The bug report (Electron 1.10.1) said the top of Settings felt crowded
 * because every section name was crammed into a horizontal scroller. The
 * fix is a persistent left sidebar grouped by purpose: any future change
 * that compresses navigation back into the top bar should fail this test.
 */
describe('SettingsPage — sidebar navigation', () => {
  beforeEach(() => {
    (api.getConfig as any).mockResolvedValue({
      claudeBin: '/bin/claude',
      cursorBin: '/bin/cursor',
      defaultModel: 'claude-opus-4-8',
      defaultCwd: '/tmp',
      port: 3051,
      publicUrl: '',

      _file: {},
    });
    (api.get as any).mockResolvedValue({});
    (api.getModelConfig as any).mockResolvedValue({
      defaultModel: 'claude-opus-4-8',
      engineDefaultModels: {},
      engineValidModels: { 'claude-code': ['claude-opus-4-8'] },
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('renders a navigation landmark labelled "Settings sections"', () => {
    const { getAllByLabelText } = render(<SettingsPage projects={[]} agents={[]} />);
    // Sidebar is rendered both desktop-side and inside the mobile drawer
    // (the drawer is hidden by default, but the desktop one is present in the DOM).
    expect(getAllByLabelText('Settings sections').length).toBeGreaterThan(0);
  });

  it('renders a flat settings sidebar without section category headers', () => {
    const { getAllByText, queryByText } = render(<SettingsPage projects={[]} agents={[]} />);
    expect(getAllByText('General').length).toBeGreaterThan(0);
    expect(getAllByText('Account').length).toBeGreaterThan(0);
    expect(getAllByText('Global Skills').length).toBeGreaterThan(0);
    expect(getAllByText('GitHub').length).toBeGreaterThan(0);
    expect(getAllByText('Notifications').length).toBeGreaterThan(0);
    expect(queryByText('Workspace')).toBeNull();
    expect(queryByText('Agents & Auth')).toBeNull();
    expect(queryByText('Automation')).toBeNull();
    expect(queryByText('Operations')).toBeNull();
  });

  it('switches the active section when a sidebar item is clicked', async () => {
    const { getAllByText, getAllByLabelText } = render(<SettingsPage projects={[]} agents={[]} />);
    const accountButtons = getAllByText('Account');
    fireEvent.click(accountButtons[0] as any);
    await waitFor(() => {
      const nav = getAllByLabelText('Settings sections')[0];
      const active = within(nav).getByRole('button', { name: 'Account' });
      expect(active!).toHaveAttribute('aria-current', 'page');
    });
  });

  it('opens the Notifications tab with the preference matrix', async () => {
    const { findByTestId } = render(
      <SettingsPage projects={[]} agents={[]} initialTab="notifications" />,
    );
    expect(await findByTestId('notification-preferences')).toBeInTheDocument();
  });

  it('marks the active sidebar item with aria-current="page"', () => {
    // Use the "Account" tab (always visible) — the previous version targeted
    // "Servers", but that tab is now Electron-only and absent in the
    // jsdom (browser-like) test environment.
    const { getAllByText } = render(
      <SettingsPage projects={[]} agents={[]} initialTab="account" />,
    );
    const accountButtons = getAllByText('Account').map((el: any) => el.closest('button'));
    const active = accountButtons.find((b: any) => b?.getAttribute('aria-current') === 'page');
    expect(active!).toBeTruthy();
  });

  // The web app is locked to a single Hub server, so the "Servers" tab
  // (which manages multi-server bookmarks) is Electron-only. In a plain
  // browser context the tab MUST NOT appear in the settings sidebar, and a
  // deep-link with initialTab="orgs" MUST redirect to a visible tab so the
  // user doesn't land on a blank settings pane.
  describe('Servers tab — Electron-only gating', () => {
    it('does NOT render the "Servers" sidebar entry in a plain browser', () => {
      const { queryByText } = render(<SettingsPage projects={[]} agents={[]} />);
      expect(queryByText('Servers')).toBeNull();
    });

    it('replaces the old Servers tab with saved Hub sign-ins under This computer', () => {
      (window as any).electronAPI = { isElectron: true };
      try {
        const view = render(<SettingsPage projects={[]} agents={[]} initialTab="orgs" />);
        expect(view.queryByRole('button', { name: 'Servers' })).toBeNull();
        expect(view.getByRole('button', { name: 'Remote Hubs' })).toBeTruthy();
        expect(view.getByRole('region', { name: 'This computer' })).toBeTruthy();
      } finally {
        delete (window as any).electronAPI;
      }
    });
  });

  it('explains This computer tabs instead of rendering blank when the window is not on the local server', async () => {
    const { isLocalBundledDeployment } = await import('../utils/auth.js');
    const previous = vi.mocked(isLocalBundledDeployment).getMockImplementation();
    vi.mocked(isLocalBundledDeployment).mockImplementation(() => false);
    (window as any).electronAPI = { isElectron: true };
    try {
      const view = render(<SettingsPage projects={[]} agents={[]} />);
      fireEvent.click(view.getByRole('button', { name: 'Remote Hubs' }));
      expect(view.getByTestId('remote-hubs-remote-mode').textContent).toMatch(
        /server that runs in the desktop app/,
      );
      expect(view.queryByRole('button', { name: 'Servers' })).toBeNull();
      fireEvent.click(view.getByRole('button', { name: 'Network access' }));
      expect(view.getByTestId('network-access-remote-mode')).toBeTruthy();
    } finally {
      delete (window as any).electronAPI;
      if (previous) vi.mocked(isLocalBundledDeployment).mockImplementation(previous);
    }
  });

  it('exposes a mobile menu trigger labelled "Open settings navigation"', () => {
    const { getByLabelText } = render(<SettingsPage projects={[]} agents={[]} />);
    expect(getByLabelText('Open settings navigation')).toBeTruthy();
  });

  // Bug "GitHub account on this page; Projects in its own tab" (Electron 1.10.1):
  // Projects must have a dedicated sidebar entry rather than being crammed
  // under the GitHub tab. The GitHub tab now hosts the personal GitHub OAuth
  // connection + server OAuth App config — and nothing per-project.
  it('does not expose a global Projects tab (moved to per-project sidebar menu)', () => {
    const { queryByText } = render(<SettingsPage projects={[]} agents={[]} />);
    expect(queryByText('Projects')).toBeNull();
  });

  it('renders project settings via ProjectsSection in single-project mode', async () => {
    const projects = [
      { id: 'p1', name: 'Acme', color: '#ff0000', cwd: '/tmp/a', githubRepo: '', agents: [] },
    ];
    const { findByText } = render(<ProjectsSection projects={projects} projectId="p1" />);
    await findByText('Project settings');
    expect(
      await findByText(
        'Configure install/build commands, session startup, secrets, and lifecycle settings for this project.',
      ),
    ).toBeTruthy();
  });

  it('renders project workflow commands on ProjectsSection, not AgentConfigSection', async () => {
    const projects = [
      {
        id: 'p1',
        name: 'Acme',
        color: '#ff0000',
        cwd: '/tmp/a',
        githubRepo: '',
        agents: [],
        commands: { install: 'npm ci', build: '', test: '', lint: '' },
      },
    ];
    const projectsView = render(<ProjectsSection projects={projects} projectId="p1" />);
    expect(await projectsView.findByText('Project Commands')).toBeTruthy();
    expect(projectsView.getByTestId('project-workflow-commands-p1')).toBeTruthy();
    expect(projectsView.getByText('Session startup')).toBeTruthy();
    expect(projectsView.queryByText('VM startup')).toBeNull();
    expect(
      projectsView.getByText('Commands that run at the start of every session. One per line.'),
    ).toBeTruthy();
    expect(projectsView.queryByText(/Session startup \(after env boot\)/)).toBeNull();
    projectsView.unmount();

    const agentsView = render(
      <AgentConfigSection projects={projects} agents={[]} projectId="p1" />,
    );
    expect(agentsView.queryByText('Project Commands')).toBeNull();
    expect(agentsView.queryByTestId('project-workflow-commands-p1')).toBeNull();
  });

  it('no longer renders the Clone URL, GitHub Repository, PR toggles, or workflow runs', async () => {
    const projects = [
      {
        id: 'p1',
        name: 'Acme',
        color: '#ff0000',
        cwd: '/tmp/a',
        githubRepo: 'acme/acme',
        agents: [],
      },
    ];
    const { queryByText, findByText } = render(
      <ProjectsSection projects={projects} projectId="p1" />,
    );
    expect(await findByText('Project settings')).toBeTruthy();
    // Removed editing surfaces (repo is now set automatically).
    expect(queryByText(/GitHub Repository/)).toBeNull();
    expect(queryByText(/Clone URL/)).toBeNull();
    // Removed PR automation controls (Hub runs its own review/CI cycle).
    // NOTE: "Auto Merge" / "Build and Review" intentionally render here now —
    // they are radio labels of the per-user default-automation panel, a
    // different surface from the old per-project PR toggles.
    expect(queryByText('Auto Review')).toBeNull();
    expect(queryByText('Wait for CI')).toBeNull();
    expect(queryByText('Wait for Resolved Comments')).toBeNull();
    expect(queryByText('PR review model')).toBeNull();
  });

  it('renders the per-user default automation panel on the project settings page', async () => {
    const projects = [
      { id: 'p1', name: 'Acme', color: '#ff0000', cwd: '/tmp/a', githubRepo: '', agents: [] },
    ];
    const { findByText } = render(<ProjectsSection projects={projects} projectId="p1" />);
    expect(await findByText('Your default automation')).toBeTruthy();
    // The Finalize automation levels are selectable here now.
    expect(await findByText('Auto Merge')).toBeTruthy();
  });

  it('exposes an AWS enable toggle that defaults off and persists via updateProject', async () => {
    const { api } = await import('../utils/api.js');
    const updateSpy = vi.spyOn(api, 'updateProject').mockResolvedValue({} as any);
    const onAgentsChange = vi.fn();
    const projects = [
      { id: 'p1', name: 'Acme', color: '#ff0000', cwd: '/tmp/a', githubRepo: '', agents: [] },
    ];
    const { getByTestId } = render(
      <ProjectsSection
        projects={projects}
        projectId="p1"
        section="other"
        onProjectsChange={onAgentsChange}
      />,
    );
    const toggle = getByTestId('project-aws-enabled-p1');
    fireEvent.click(toggle as any);
    await waitFor(() => {
      expect(updateSpy!).toHaveBeenCalledWith('p1', { awsEnabled: true });
    });
    updateSpy.mockRestore();
  });

  it('exposes an Infrastructure enable toggle that defaults off and persists via updateProject', async () => {
    const { api } = await import('../utils/api.js');
    const updateSpy = vi.spyOn(api, 'updateProject').mockResolvedValue({} as any);
    const onProjectsChange = vi.fn();
    const projects = [
      { id: 'p1', name: 'Acme', color: '#ff0000', cwd: '/tmp/a', githubRepo: '', agents: [] },
    ];
    const { getByTestId } = render(
      <ProjectsSection
        projects={projects}
        projectId="p1"
        section="other"
        onProjectsChange={onProjectsChange}
      />,
    );
    fireEvent.click(getByTestId('project-infra-enabled-p1') as any);
    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledWith('p1', { infraEnabled: true });
    });
    updateSpy.mockRestore();
  });

  it('exposes a Feature request approval toggle that defaults off and persists via updateProject', async () => {
    const { api } = await import('../utils/api.js');
    const updateSpy = vi.spyOn(api, 'updateProject').mockResolvedValue({} as any);
    const onProjectsChange = vi.fn();
    const projects = [
      { id: 'p1', name: 'Acme', color: '#ff0000', cwd: '/tmp/a', githubRepo: '', agents: [] },
    ];
    const { getByTestId } = render(
      <ProjectsSection
        projects={projects}
        projectId="p1"
        section="other"
        onProjectsChange={onProjectsChange}
      />,
    );
    const toggle = getByTestId('project-voting-enabled-p1');
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(toggle as any);
    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledWith('p1', { voting: { enabled: true } });
    });
    updateSpy.mockRestore();
  });

  it('does NOT render the project list on the GitHub tab anymore', async () => {
    const projects = [
      { id: 'p1', name: 'Acme', color: '#ff0000', cwd: '/tmp/a', githubRepo: '', agents: [] },
    ];
    const { queryByText, findByText } = render(
      <SettingsPage projects={projects} agents={[]} initialTab="github" />,
    );
    // GitHub Settings heading still present…
    await findByText('GitHub Settings');
    // …but the per-project block is gone from this tab.
    expect(queryByText('Project Settings')).toBeFalsy();
  });

  it('keeps only server-wide config on the GitHub tab and points to Connections', async () => {
    const { findByText, queryByText, getByText } = render(
      <SettingsPage projects={[]} agents={[]} initialTab="github" />,
    );
    await findByText('GitHub Settings');
    expect(getByText(/Settings → Account → Connections/)).toBeTruthy();
    // Let any async section loads settle before asserting absence.
    await new Promise((r) => setTimeout(r, 0));
    expect(queryByText('GitHub Account')).toBeNull();
  });

  it('regression: an old Connections link opens Account with the personal GitHub account', async () => {
    const { findByText, container } = render(
      <SettingsPage projects={[]} agents={[]} initialTab="connections" />,
    );
    await findByText('Connections', { selector: 'h3' });
    await findByText('GitHub Account');
    expect(container.querySelector('#account-connections')).toBeTruthy();
  });

  it('opens Account > Connections from the account:connections view', async () => {
    const { findByText } = render(
      <SettingsPage projects={[]} agents={[]} initialTab="account" initialSection="connections" />,
    );
    await findByText('Connections', { selector: 'h3' });
    await findByText('GitHub Account');
  });

  it('has no Connections tab in the settings navigation', async () => {
    const view = render(<SettingsPage projects={[]} agents={[]} />);
    await view.findAllByRole('button', { name: 'Account' });
    const nav = view.getAllByLabelText('Settings sections')[0];
    const labels = within(nav)
      .getAllByRole('button')
      .map((b: any) => b.getAttribute('aria-label') || b.textContent?.trim());
    expect(labels).toContain('Account');
    expect(labels).not.toContain('Connections');
  });
});

/**
 * The Connection Mode (Local/Remote) toggle is meaningful only when the
 * client is decoupled from its server — i.e. Electron, which can spawn a
 * bundled local server *or* HTTP/WS to a remote one. The web client is
 * served *by* its server, so the page's origin *is* the server URL: there
 * is no other server it could sensibly point at, and rendering the toggle
 * just lets users put their org into a state where the configured
 * `remoteUrl` disagrees with the actual page origin.
 *
 * These tests guard the hide-on-web behavior in both the per-org edit
 * form and the "Add Server" form.
 */
describe('ProjectsSection — retired visibility and mode editors', () => {
  beforeEach(() => {
    (api.getModelConfig as any).mockResolvedValue({
      defaultModel: 'claude-opus-4-8',
      engineDefaultModels: {},
      engineValidModels: { 'claude-code': ['claude-opus-4-8'] },
    });
    (api.updateProject as any).mockResolvedValue({ ok: true } as any);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('does not render Visibility or Project mode editors (Members / create-time assignment replace them)', async () => {
    const project = {
      id: 'p1',
      name: 'Demo',
      cwd: '/tmp/p1',
      ahw: '/tmp/p1-ahw',
      color: '#6366f1',
      visibility: 'shared',
      mode: 'dev',
      ownerUserId: null,
      agents: [],
    };
    const { queryByTestId, queryByText } = render(
      <ProjectsSection
        projects={[project]}
        onProjectsChange={() => {}}
        initialExpandedProjectId="p1"
      />,
    );
    await waitFor(() => {
      expect(queryByTestId('project-visibility-select-p1')).toBeNull();
    });
    expect(queryByText('Visibility')).toBeNull();
    expect(queryByText('Project mode')).toBeNull();
  });
});

/**
 * Regression guard for the per-user override save race.
 *
 * Saves now go through the per-AGENT merge endpoints, so editing one agent
 * sends only that agent's key — it can never clobber another agent's pick
 * (the whole-map lost-update window the reviewer flagged). Each agent's write
 * carries its own value, independent of what's in flight for another agent.
 */
describe('AgentConfigSection — per-user override saves are race-safe', () => {
  beforeEach(() => {
    (api.getConfig as any).mockResolvedValue({ claudeBin: '/bin/claude', _file: {} });
    (api.get as any).mockResolvedValue({});
    (api.getModelConfig as any).mockResolvedValue({
      defaultModel: 'claude-opus-4-8',
      engineDefaultModels: { 'claude-code': 'claude-opus-4-8' },
      engineValidModels: { 'claude-code': ['claude-opus-4-8', 'claude-sonnet-4-20250514'] },
    });
    (api.getMyAgentModelOverrides as any).mockResolvedValue({ agentModelOverrides: {} });
    (api.getMyAgentEngineOverrides as any).mockResolvedValue({ agentEngineOverrides: {} });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('sends a per-agent merge call per edit and never clobbers another agent', async () => {
    const agents = [
      {
        id: 'agent-a',
        name: 'Agent A',
        role: 'lead',
        engine: 'claude-code',
        active: true,
        projectId: 'p1',
      },
      {
        id: 'agent-b',
        name: 'Agent B',
        role: 'lead',
        engine: 'claude-code',
        active: true,
        projectId: 'p1',
      },
    ];

    // Agent A's save hangs until released, so Agent B is edited while it's in
    // flight — the exact window the old whole-map PUT could lose.
    let releaseFirst: any;
    const firstPut = new Promise((resolve: any) => {
      releaseFirst = resolve;
    });
    (api.putMyAgentModelOverride as any)
      .mockImplementationOnce((id: any, body: any) =>
        firstPut.then(() => ({ agentModelOverrides: { [id]: body.model } })),
      )
      .mockImplementation((id: any, body: any) =>
        Promise.resolve({ agentModelOverrides: { [id]: body.model } }),
      );

    const { findByText, getByTestId } = render(
      <AgentConfigSection
        projects={[{ id: 'p1', name: 'Acme', cwd: '/tmp', agents: [] }]}
        agents={agents}
        projectId="p1"
        onAgentsChange={() => {}}
      />,
    );

    // Expand Agent A and pick a model (call #1 — now pending).
    fireEvent.click(await findByText('Agent A' as any));
    fireEvent.change(getByTestId('per-user-model-select' as any), {
      target: { value: 'claude-sonnet-4-20250514' },
    });
    await waitFor(() => expect(api.putMyAgentModelOverride).toHaveBeenCalledTimes(1));

    // Collapse A, expand B, pick a different model while A's call is in flight
    // (only one card expands at a time, mirroring real usage).
    fireEvent.click(await findByText('Agent B' as any));
    fireEvent.change(getByTestId('per-user-model-select' as any), {
      target: { value: 'claude-opus-4-8' },
    });
    releaseFirst();

    await waitFor(() => expect(api.putMyAgentModelOverride).toHaveBeenCalledTimes(2));
    // Each agent was saved with ONLY its own id + value — no whole-map payload
    // exists to drop the other agent's change.
    expect(api.putMyAgentModelOverride).toHaveBeenCalledWith('agent-a', {
      model: 'claude-sonnet-4-20250514',
    });
    expect(api.putMyAgentModelOverride).toHaveBeenCalledWith('agent-b', {
      model: 'claude-opus-4-8',
    });
  });
});

describe('AgentConfigSection — per-user engine/model only', () => {
  beforeEach(() => {
    (api.getConfig as any).mockResolvedValue({ claudeBin: '/bin/claude', _file: {} });
    (api.get as any).mockResolvedValue({});
    (api.getModelConfig as any).mockResolvedValue({
      defaultModel: 'claude-opus-4-8',
      engineDefaultModels: { 'claude-code': 'claude-opus-4-8', 'codex-cli': 'gpt-5.2' },
      engineValidModels: {
        'claude-code': ['claude-opus-4-8', 'claude-sonnet-4-6'],
        'codex-cli': ['gpt-5.2', 'gpt-5.5'],
      },
    });
    (api.getMyAgentEngineOverrides as any).mockResolvedValue({ agentEngineOverrides: {} });
    (api.getSkills as any).mockResolvedValue([]);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  const agent = {
    id: 'agent-a',
    name: 'Agent A',
    role: 'lead',
    engine: 'claude-code',
    active: true,
    projectId: 'p1',
  };

  function renderSection() {
    return render(
      <AgentConfigSection
        projects={[{ id: 'p1', name: 'Acme', cwd: '/tmp', agents: [] }]}
        agents={[agent]}
        projectId="p1"
        onAgentsChange={() => {}}
      />,
    );
  }

  it('has no shared engine field; engine and model are per-user picks', async () => {
    (api.getMyAgentModelOverrides as any).mockResolvedValue({ agentModelOverrides: {} });
    const { findByText, queryByTestId, queryByText, getByTestId } = renderSection();
    fireEvent.click(await findByText('Agent A' as any));
    expect(queryByTestId('agent-shared-engine' as any)).toBeNull();
    expect(queryByText(/Engine \(shared\)/ as any)).toBeNull();
    expect(queryByText('Only for me' as any)).toBeNull();
    expect(getByTestId('per-user-engine-select' as any)).toHaveValue('claude-code');
  });

  it('saves an engine pick as a per-user override, never on the agent row', async () => {
    (api.getMyAgentModelOverrides as any).mockResolvedValue({ agentModelOverrides: {} });
    (api.putMyAgentEngineOverride as any).mockResolvedValue({
      agentEngineOverrides: { 'agent-a': { engine: 'codex-cli' } },
    });
    (api.updateAgent as any).mockResolvedValue({ ...agent, name: 'Renamed' });

    const { findByText, getByTestId, getByDisplayValue } = renderSection();
    fireEvent.click(await findByText('Agent A' as any));
    fireEvent.change(getByTestId('per-user-engine-select' as any), {
      target: { value: 'codex-cli' },
    });
    await waitFor(() =>
      expect(api.putMyAgentEngineOverride).toHaveBeenCalledWith('agent-a', { engine: 'codex-cli' }),
    );

    fireEvent.change(getByDisplayValue('Agent A' as any), { target: { value: 'Renamed' } });
    fireEvent.click(await findByText('Save' as any));
    await waitFor(() => expect(api.updateAgent).toHaveBeenCalled());
    expect((api.updateAgent as any).mock.calls[0][1]).not.toHaveProperty('engine');
  });
});

describe('AgentConfigSection — allowed-skills multi-select', () => {
  beforeEach(() => {
    (api.getConfig as any).mockResolvedValue({ claudeBin: '/bin/claude', _file: {} });
    (api.get as any).mockResolvedValue({});
    (api.getModelConfig as any).mockResolvedValue({
      defaultModel: 'claude-opus-4-8',
      engineDefaultModels: { 'claude-code': 'claude-opus-4-8' },
      engineValidModels: { 'claude-code': ['claude-opus-4-8'] },
    });
    (api.getMyAgentModelOverrides as any).mockResolvedValue({ agentModelOverrides: {} });
    (api.getMyAgentEngineOverrides as any).mockResolvedValue({ agentEngineOverrides: {} });
    (api.getSkills as any).mockResolvedValue([
      { id: 'kanban', name: 'kanban', description: 'manage cards' },
      { id: 'github', name: 'github', description: 'repos' },
      { id: 'aws-cli', name: 'aws-cli', description: 'aws' },
    ]);
    (api.updateAgent as any).mockResolvedValue({ ok: true } as any);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  const baseAgent = {
    id: 'agent-a',
    name: 'Agent A',
    role: 'lead',
    engine: 'claude-code',
    active: true,
    projectId: 'p1',
  };

  function renderSection(agents: any) {
    return render(
      <AgentConfigSection
        projects={[{ id: 'p1', name: 'Acme', cwd: '/tmp', agents: [] }]}
        agents={agents}
        projectId="p1"
        onAgentsChange={() => {}}
      />,
    );
  }

  it('defaults to ALL (unrestricted) and hides the checkbox list', async () => {
    const { findByText, getByTestId, queryByTestId } = renderSection([baseAgent]);
    fireEvent.click(await findByText('Agent A' as any));
    expect(getByTestId('agent-allowed-skills-toggle').textContent).toBe('ALL');
    expect(queryByTestId('agent-allowed-skills-list')).toBeNull();
  });

  it('enabling restriction seeds with every skill and lets you remove one', async () => {
    const { findByText, getByTestId, findByTestId } = renderSection([baseAgent]);
    fireEvent.click(await findByText('Agent A' as any));
    // Toggle is disabled until the skill list loads — wait for that.
    await waitFor(() => expect(getByTestId('agent-allowed-skills-toggle')).not.toBeDisabled());

    // Turn restriction ON — seeds the allowlist with all known skill ids.
    fireEvent.click(getByTestId('agent-allowed-skills-toggle' as any));
    expect(getByTestId('agent-allowed-skills-toggle').textContent).toBe('RESTRICTED');
    const list = await findByTestId('agent-allowed-skills-list');
    const boxes = within(list).getAllByRole('checkbox');
    expect(boxes!).toHaveLength(3);
    expect(boxes.every((b: any) => (b as any).checked)).toBe(true);

    // Uncheck github, then save.
    fireEvent.click(boxes[1] as any);
    fireEvent.click(await findByText('Save' as any));

    await waitFor(() => expect(api.updateAgent).toHaveBeenCalled());
    const payload = (api.updateAgent as any).mock.calls[0][1];
    expect(payload.allowedSkills).toEqual(['kanban', 'aws-cli']);
  });

  it('an already-restricted agent renders only its allowed boxes checked', async () => {
    const { findByText, getByTestId, findByTestId } = renderSection([
      { ...baseAgent, allowedSkills: ['kanban'] },
    ]);
    fireEvent.click(await findByText('Agent A' as any));
    expect(getByTestId('agent-allowed-skills-toggle').textContent).toBe('RESTRICTED');
    const list = await findByTestId('agent-allowed-skills-list');
    const boxes = within(list).getAllByRole('checkbox');
    expect((boxes[0] as any).checked).toBe(true); // kanban
    expect((boxes[1] as any).checked).toBe(false); // github
    expect((boxes[2] as any).checked).toBe(false); // aws-cli
  });

  it('toggling RESTRICTED off clears the allowlist (sends null)', async () => {
    const { findByText, getByTestId } = renderSection([
      { ...baseAgent, allowedSkills: ['kanban'] },
    ]);
    fireEvent.click(await findByText('Agent A' as any));
    await waitFor(() => expect(getByTestId('agent-allowed-skills-toggle')).not.toBeDisabled());
    fireEvent.click(getByTestId('agent-allowed-skills-toggle' as any));
    expect(getByTestId('agent-allowed-skills-toggle').textContent).toBe('ALL');
    fireEvent.click(await findByText('Save' as any));
    await waitFor(() => expect(api.updateAgent).toHaveBeenCalled());
    expect((api.updateAgent as any).mock.calls[0][1].allowedSkills).toBeNull();
  });

  it('keeps the toggle disabled and shows an error when the skill list fails to load', async () => {
    // Regression: a transient /agents/:id/skills failure must NOT enable the
    // ALL->RESTRICTED toggle with an empty allowlist (a save would then write
    // allowedSkills: [] and wipe every skill).
    (api.getSkills as any).mockRejectedValueOnce(new Error('boom'));
    const { findByText, getByTestId, findByTestId, queryByTestId } = renderSection([baseAgent]);
    fireEvent.click(await findByText('Agent A' as any));

    await findByTestId('agent-allowed-skills-error');
    expect(getByTestId('agent-allowed-skills-toggle')).toBeDisabled();
    expect(getByTestId('agent-allowed-skills-toggle').textContent).toBe('ALL');

    // Clicking the disabled toggle must not flip to RESTRICTED.
    fireEvent.click(getByTestId('agent-allowed-skills-toggle' as any));
    expect(getByTestId('agent-allowed-skills-toggle').textContent).toBe('ALL');
    expect(queryByTestId('agent-allowed-skills-list')).toBeNull();
  });

  it('Retry re-fetches and enables restriction after a failed load', async () => {
    (api.getSkills as any).mockRejectedValueOnce(new Error('boom'));
    const { findByText, getByTestId, findByTestId } = renderSection([baseAgent]);
    fireEvent.click(await findByText('Agent A' as any));

    await findByTestId('agent-allowed-skills-error');
    // Next fetch (triggered by Retry) succeeds.
    fireEvent.click(getByTestId('agent-allowed-skills-retry' as any));

    await waitFor(() => expect(getByTestId('agent-allowed-skills-toggle')).not.toBeDisabled());
    fireEvent.click(getByTestId('agent-allowed-skills-toggle' as any));
    const list = await findByTestId('agent-allowed-skills-list');
    expect(within(list).getAllByRole('checkbox')).toHaveLength(3);
  });
});

describe('AgentConfigSection — context files', () => {
  beforeEach(() => {
    (api.getConfig as any).mockResolvedValue({ claudeBin: '/bin/claude', _file: {} });
    (api.get as any).mockResolvedValue({});
    (api.getModelConfig as any).mockResolvedValue({
      defaultModel: 'claude-opus-4-8',
      engineDefaultModels: { 'claude-code': 'claude-opus-4-8' },
      engineValidModels: { 'claude-code': ['claude-opus-4-8'] },
    });
    (api.getMyAgentModelOverrides as any).mockResolvedValue({ agentModelOverrides: {} });
    (api.getMyAgentEngineOverrides as any).mockResolvedValue({ agentEngineOverrides: {} });
    (api.getSkills as any).mockResolvedValue([]);
    (api.getContext as any).mockResolvedValue({
      'AGENTS.md': '# Project agents',
      'IDENTITY.md': '# I am agent a',
      'SOUL.md': '# leftover soul',
      'USER.md': '# leftover user',
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  const agent = {
    id: 'agent-a',
    name: 'Agent A',
    role: 'lead',
    engine: 'claude-code',
    active: true,
    projectId: 'p1',
  };

  it('shows project AGENTS.md and per-agent IDENTITY.md, not the leftover shared files', async () => {
    const { findByTestId, queryByTestId, findByText } = render(
      <AgentConfigSection
        projects={[{ id: 'p1', name: 'Acme', cwd: '/tmp', agents: [] }]}
        agents={[agent]}
        projectId="p1"
        onAgentsChange={() => {}}
      />,
    );

    expect(await findByTestId('context-file-AGENTS.md')).toBeTruthy();
    expect(await findByText('AGENTS.md')).toBeTruthy();
    expect(queryByTestId('context-file-SOUL.md')).toBeNull();
    expect(queryByTestId('context-file-USER.md')).toBeNull();
    expect(queryByTestId('context-file-TOOLS.md')).toBeNull();
    expect(queryByTestId('context-file-MEMORY.md')).toBeNull();
    expect(queryByTestId('context-file-IDENTITY.md')).toBeNull();

    fireEvent.click(await findByText('Agent A' as any));
    expect(await findByTestId('context-file-IDENTITY.md')).toBeTruthy();
    expect(queryByTestId('context-file-SOUL.md')).toBeNull();
  });

  it('gates AGENTS.md on a rejected read instead of offering an empty editable file', async () => {
    (api.getContext as any).mockRejectedValue(new Error('boom'));
    const { findByTestId, queryByText } = render(
      <AgentConfigSection
        projects={[{ id: 'p1', name: 'Acme', cwd: '/tmp', agents: [] }]}
        agents={[agent]}
        projectId="p1"
        onAgentsChange={() => {}}
      />,
    );

    // Error surface with a retry, not an editable empty textarea.
    expect(await findByTestId('context-file-AGENTS.md-error')).toBeTruthy();
    expect(queryByText('Edit')).toBeNull();
    expect(api.saveContext as any).not.toHaveBeenCalled();
  });

  it('retries a failed AGENTS.md read', async () => {
    (api.getContext as any).mockRejectedValueOnce(new Error('boom'));
    (api.getContext as any).mockResolvedValue({ 'AGENTS.md': '# recovered' });
    const { findByTestId, findByText } = render(
      <AgentConfigSection
        projects={[{ id: 'p1', name: 'Acme', cwd: '/tmp', agents: [] }]}
        agents={[agent]}
        projectId="p1"
        onAgentsChange={() => {}}
      />,
    );

    const error = await findByTestId('context-file-AGENTS.md-error');
    fireEvent.click(within(error).getByText('Retry'));
    // A successful reload replaces the error state with the editable panel.
    expect(await findByText('Edit')).toBeTruthy();
  });

  it('gates IDENTITY.md on a rejected read', async () => {
    // Reject every context read; expanding the agent row drives the IDENTITY
    // fetch, which must surface an error rather than an empty editable file.
    (api.getContext as any).mockRejectedValue(new Error('boom'));
    const { findByText, findByTestId } = render(
      <AgentConfigSection
        projects={[{ id: 'p1', name: 'Acme', cwd: '/tmp', agents: [] }]}
        agents={[agent]}
        projectId="p1"
        onAgentsChange={() => {}}
      />,
    );
    fireEvent.click(await findByText('Agent A' as any));
    // The IDENTITY panel renders collapsed; expand it to reveal the state body.
    const identityCard = await findByTestId('context-file-IDENTITY.md');
    fireEvent.click(within(identityCard).getByText('IDENTITY.md'));
    expect(await findByTestId('context-file-IDENTITY.md-error')).toBeTruthy();
    expect(api.saveContext as any).not.toHaveBeenCalled();
  });

  it('does not present a prior project AGENTS.md as editable while the next read is pending', async () => {
    (api.getContext as any).mockResolvedValue({ 'AGENTS.md': 'ALPHA_PROJECT_BODY' });
    const agentB = { ...agent, id: 'agent-b', name: 'Agent B', projectId: 'p2' };
    const { findByText, rerender, findByTestId, queryByText } = render(
      <AgentConfigSection
        projects={[{ id: 'p1', name: 'Acme', cwd: '/tmp', agents: [] }]}
        agents={[agent]}
        projectId="p1"
        onAgentsChange={() => {}}
      />,
    );
    expect(await findByText('ALPHA_PROJECT_BODY')).toBeTruthy();

    // Switch to project B with a read that never settles during this window.
    (api.getContext as any).mockReturnValue(new Promise(() => {}));
    rerender(
      <AgentConfigSection
        projects={[{ id: 'p2', name: 'Beta', cwd: '/tmp', agents: [] }]}
        agents={[agentB]}
        projectId="p2"
        onAgentsChange={() => {}}
      />,
    );

    // The panel gates on load — project A's body is gone and no editor is open,
    // so a save can't copy A's AGENTS.md through project B's agent id.
    expect(await findByTestId('context-file-AGENTS.md-loading')).toBeTruthy();
    expect(queryByText('ALPHA_PROJECT_BODY')).toBeNull();
    expect(queryByText('Edit')).toBeNull();
    expect(api.saveContext as any).not.toHaveBeenCalled();
  });

  it('does not render a PR Reviewer GitHub username field', async () => {
    const { findByText, queryByLabelText, queryByPlaceholderText, queryByText } = render(
      <AgentConfigSection
        projects={[{ id: 'p1', name: 'Acme', cwd: '/tmp', agents: [] }]}
        agents={[agent]}
        projectId="p1"
        onAgentsChange={() => {}}
      />,
    );

    fireEvent.click(await findByText('Agent A' as any));
    expect(queryByText(/PR Reviewer/)).toBeNull();
    expect(queryByLabelText(/PR Reviewer/)).toBeNull();
    expect(queryByPlaceholderText('github-username')).toBeNull();
  });
});

describe('settings ownership scopes', () => {
  beforeEach(async () => {
    const { hasRole, isLocalBundledDeployment } = await import('../utils/auth.js');
    vi.mocked(hasRole).mockReturnValue(true);
    vi.mocked(isLocalBundledDeployment).mockReturnValue(false);
    vi.mocked(api.getConfig).mockResolvedValue({
      claudeBin: '/local/claude',
      defaultCwd: '/local',
    } as any);
    vi.mocked(api.get).mockResolvedValue({});
  });
  afterEach(() => {
    delete (window as any).electronAPI;
    vi.clearAllMocks();
  });

  it('hides machine configuration on the web', async () => {
    const view = render(<SettingsPage projects={[]} agents={[]} />);
    await view.findByText('General Settings');
    expect(view.getByRole('region', { name: 'Hub admin' })).toBeTruthy();
    expect(view.getByRole('region', { name: 'Project' })).toBeTruthy();
    expect(view.queryByRole('region', { name: 'This computer' })).toBeNull();
    expect(view.queryByText('CLI Binary Paths')).toBeNull();
  });

  it('shows all three editable scopes on an unlinked desktop', async () => {
    (window as any).electronAPI = { isElectron: true };
    const { hasRole } = await import('../utils/auth.js');
    vi.mocked(hasRole).mockReturnValue(true);
    const view = render(<SettingsPage projects={[{ id: 'local' }]} agents={[]} />);
    for (const name of ['Hub admin', 'Project', 'This computer'])
      expect(view.getByRole('region', { name })).toBeTruthy();
    expect(view.queryByRole('link', { name: 'Open Hub admin' })).toBeNull();
    expect(view.getByRole('button', { name: 'Global API Keys' })).toBeTruthy();
  });

  it('hides the entire Hub admin section from a regular web user, including deep links', async () => {
    const { hasRole } = await import('../utils/auth.js');
    vi.mocked(hasRole).mockReturnValue(false);
    const view = render(<SettingsPage initialTab="github" projects={[]} agents={[]} />);
    expect(view.queryByRole('region', { name: 'Hub admin' })).toBeNull();
    expect(view.queryByRole('heading', { name: 'GitHub Settings' })).toBeNull();
    expect(view.getByRole('region', { name: 'Project' })).toBeTruthy();
    vi.mocked(hasRole).mockReturnValue(true);
  });

  it('replaces linked Hub admin fields with an external link even for a deep link', async () => {
    (window as any).electronAPI = { isElectron: true };
    const view = render(
      <SettingsPage
        initialTab="github"
        projects={[
          { id: 'local', remoteLink: { gateway: true, hubUrl: 'https://hub.example.com/' } },
        ]}
        agents={[]}
      />,
    );
    expect(view.getByRole('link', { name: 'Open Hub admin' }).getAttribute('href')).toBe(
      'https://hub.example.com/#/settings:organization',
    );
    expect(view.getByRole('region', { name: 'This computer' })).toBeTruthy();
    expect(view.queryByRole('button', { name: 'Global API Keys' })).toBeNull();
    expect(view.queryByRole('button', { name: 'GitHub' })).toBeNull();
    fireEvent.click(view.getByRole('button', { name: 'CLI paths and default folder' }));
    await view.findByDisplayValue('/local/claude');
    expect(view.getByLabelText('Default folder')).toBeTruthy();
  });
});

describe('Production signals links from each way into project settings', () => {
  const projects = [
    { id: 'p0', name: 'First', cwd: '/tmp/0', agents: [] },
    { id: 'p1', name: 'Acme', cwd: '/tmp/a', agents: [] },
  ];
  const links = [
    ['Open the Signals list', 'signals:p1'],
    ['Set the spike threshold in Logs, Sources', 'logs:p1:sources'],
    ['Open Customer Issues', 'support', 'p1'],
    ['Choose the alert rules', 'project-settings:p1:alerts'],
  ];

  async function expectLinksWork(view: ReturnType<typeof render>, onNavigate: any) {
    await view.findByLabelText('Session owner');
    for (const [name, ...target] of links) {
      onNavigate.mockClear();
      fireEvent.click(view.getByRole('button', { name }));
      expect(onNavigate.mock.calls).toEqual([target]);
    }
  }

  it('work from global Settings', async () => {
    const onNavigate = vi.fn();
    const view = render(
      <RealSettingsPage
        projects={projects}
        projectId="p1"
        agents={[]}
        initialTab="projects"
        onNavigate={onNavigate}
      />,
    );
    fireEvent.click(view.getByTestId('project-settings-tab-signals'));
    await expectLinksWork(view, onNavigate);
  });

  it('work from the project menu', async () => {
    const onNavigate = vi.fn();
    const view = render(
      <ProjectMenuPage
        projects={projects}
        project={projects[1]}
        projectId="p1"
        tab="settings"
        settingsSection="signals"
        onNavigate={onNavigate}
      />,
    );
    await expectLinksWork(view, onNavigate);
  });
});

describe('ProjectsSection: project settings sections', () => {
  const projects = [
    {
      id: 'p1',
      name: 'Acme',
      color: '#ff0000',
      cwd: '/tmp/a',
      githubRepo: '',
      agents: [],
      commands: { install: 'npm ci', build: '', test: '', lint: '' },
      orchestrationBudgets: { maxContinuationDepth: 3 },
    },
  ];

  it('opens on Session setup and shows only that section', async () => {
    const view = render(<ProjectsSection projects={projects} projectId="p1" />);
    const nav = view.getByLabelText('Project settings sections');
    expect(
      within(nav)
        .getAllByRole('button')
        .map((b: any) => b.textContent),
    ).toEqual([
      'Session setup',
      'Optimization',
      'Secrets',
      'Members',
      'Alerts',
      'Production signals',
      'Feature Map',
      'Rules',
      'Git',
      'Other',
    ]);
    expect(await view.findByText('Project Commands')).toBeTruthy();
    expect(view.queryByTestId('project-react-budgets-p1')).toBeNull();
    expect(view.queryByTestId('project-aws-enabled-p1')).toBeNull();
    expect(view.queryByText('Delete Project')).toBeNull();
  });

  it('switches sections locally when uncontrolled', async () => {
    const view = render(<ProjectsSection projects={projects} projectId="p1" />);
    fireEvent.click(view.getByTestId('project-settings-tab-other'));
    expect(view.getByTestId('project-aws-enabled-p1')).toBeTruthy();
    expect(view.getByText('Delete Project')).toBeTruthy();
    expect(view.queryByText('Project Commands')).toBeNull();

    fireEvent.click(view.getByTestId('project-settings-tab-optimization'));
    expect(view.getByTestId('project-react-budgets-p1')).toBeTruthy();
    expect(view.queryByTestId('project-aws-enabled-p1')).toBeNull();
  });

  it('has a tab of its own for production signals', async () => {
    const view = render(<ProjectsSection projects={projects} projectId="p1" section="signals" />);
    expect(view.getByTestId('project-settings-tab-signals')).toHaveAttribute(
      'aria-current',
      'page',
    );
    expect(await view.findByLabelText('Session owner')).toBeTruthy();
    expect(view.getByTestId('signals-source-log_issue')).toBeTruthy();
  });

  it('reports the chosen section to the route when controlled', () => {
    const onSectionChange = vi.fn();
    const view = render(
      <ProjectsSection
        projects={projects}
        projectId="p1"
        section="git"
        onSectionChange={onSectionChange}
      />,
    );
    expect(view.getByTestId('project-settings-section-git')).toBeTruthy();
    expect(view.getByText('Test Connection')).toBeTruthy();
    fireEvent.click(view.getByTestId('project-settings-tab-alerts'));
    expect(onSectionChange).toHaveBeenCalledWith('alerts');
    // The route owns the section, so nothing moves until it changes.
    expect(view.getByTestId('project-settings-section-git')).toBeTruthy();
  });

  it('has no Setup section on a project created without the option, also from a link', () => {
    const linked = render(
      <ProjectsSection
        projects={projects}
        projectId="p1"
        section="setup"
        onSectionChange={vi.fn()}
      />,
    );
    expect(linked.queryByTestId('project-settings-tab-setup')).toBeNull();
    expect(linked.queryByTestId('project-setup-status')).toBeNull();
    expect(linked.getByTestId('project-settings-section-session-setup')).toBeTruthy();
  });

  it('has no Goals section on a project created without the option, also from a link', () => {
    const linked = render(
      <ProjectsSection
        projects={projects}
        projectId="p1"
        section="goals"
        onSectionChange={vi.fn()}
      />,
    );
    expect(linked.queryByTestId('project-settings-tab-goals')).toBeNull();
    expect(linked.queryByTestId('project-goals')).toBeNull();
    expect(linked.getByTestId('project-settings-section-session-setup')).toBeTruthy();
  });

  it('has no Autonomy section on a project created without the option, also from a link', () => {
    const linked = render(
      <ProjectsSection
        projects={projects}
        projectId="p1"
        section="autonomy"
        onSectionChange={vi.fn()}
      />,
    );
    expect(linked.queryByTestId('project-settings-tab-autonomy')).toBeNull();
    expect(linked.getByTestId('project-settings-section-session-setup')).toBeTruthy();
    expect(linked.queryByText(/self.?running|autonomy/i)).toBeNull();
  });

  it('has it on a project created with the option', () => {
    const view = render(
      <ProjectsSection
        projects={[{ ...projects[0], autonomy: { enabled: false } }]}
        projectId="p1"
      />,
    );
    expect(view.getByTestId('project-settings-tab-autonomy')).toBeTruthy();
    expect(view.getByTestId('project-settings-tab-setup')).toBeTruthy();
    expect(view.getByTestId('project-settings-tab-goals')).toBeTruthy();
  });

  it('saves commands without touching ReAct budgets', async () => {
    const updateSpy = vi.spyOn(api, 'updateProject').mockResolvedValue({} as any);
    const view = render(<ProjectsSection projects={projects} projectId="p1" />);
    fireEvent.click(view.getByTestId('project-workflow-commands-save-p1'));
    await waitFor(() => expect(updateSpy).toHaveBeenCalledTimes(1));
    const payload = updateSpy.mock.calls[0][1] as any;
    expect(payload).toEqual({
      commands: { install: 'npm ci', build: null, test: null, lint: null },
      sessionStartupCommandsAll: [],
    });
    expect('orchestrationBudgets' in payload).toBe(false);
    updateSpy.mockRestore();
  });

  it('saves ReAct budgets without touching commands', async () => {
    const updateSpy = vi.spyOn(api, 'updateProject').mockResolvedValue({} as any);
    const view = render(
      <ProjectsSection projects={projects} projectId="p1" section="optimization" />,
    );
    fireEvent.click(view.getByTestId('project-react-budgets-save-p1'));
    await waitFor(() => expect(updateSpy).toHaveBeenCalledTimes(1));
    const payload = updateSpy.mock.calls[0][1] as any;
    expect(Object.keys(payload)).toEqual(['orchestrationBudgets']);
    expect(payload.orchestrationBudgets).toEqual({ maxContinuationDepth: 3 });
    updateSpy.mockRestore();
  });

  it('lists every section under a heading on the all-projects view', async () => {
    const view = render(<ProjectsSection projects={projects} initialExpandedProjectId="p1" />);
    expect(await view.findByText('Project Commands')).toBeTruthy();
    expect(view.getByTestId('project-react-budgets-p1')).toBeTruthy();
    expect(view.getByTestId('project-aws-enabled-p1')).toBeTruthy();
    expect(view.queryByLabelText('Project settings sections')).toBeNull();
  });
});
