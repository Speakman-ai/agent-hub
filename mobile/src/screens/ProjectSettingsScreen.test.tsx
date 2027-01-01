// @vitest-environment jsdom
import React from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const apiMocks = vi.hoisted(() => ({
  updateProject: vi.fn(() => Promise.resolve({})),
  deleteProject: vi.fn(() => Promise.resolve({})),
  getFindingCheckSettings: vi.fn(() => Promise.resolve({ threshold: 3 })),
  setFindingCheckThreshold: vi.fn(() => Promise.resolve({ threshold: 4 })),
}));

function host(tag: string) {
  return ({ children, testID, onPress, style }: any) =>
    React.createElement(
      tag,
      { 'data-testid': testID, onClick: onPress, style: Array.isArray(style) ? undefined : style },
      children,
    );
}

function SwitchMock({ testID, value, onValueChange, disabled }: any) {
  return React.createElement('input', {
    type: 'checkbox',
    'data-testid': testID,
    checked: !!value,
    disabled: disabled || undefined,
    onChange: (e: any) => onValueChange?.(e.target.checked),
  });
}

vi.mock('react-native', () => ({
  View: host('div'),
  Text: host('span'),
  ScrollView: host('div'),
  TouchableOpacity: host('button'),
  ActivityIndicator: host('span'),
  Switch: SwitchMock,
  TextInput: ({ testID, value, onChangeText }: any) =>
    React.createElement('input', {
      'data-testid': testID,
      value,
      onInput: (event: any) => onChangeText?.(event.target.value),
      readOnly: true,
    }),
  Alert: { alert: vi.fn() },
  StyleSheet: { create: (styles: any) => styles },
}));
vi.mock('react-native-safe-area-context', () => ({ SafeAreaView: host('main') }));
vi.mock('../utils/api', () => ({ api: apiMocks }));
vi.mock('../components/ProjectScreenHeader', () => ({ default: () => null }));
vi.mock('../components/settings/ProjectDefaultAutomationSection', () => ({ default: () => null }));
vi.mock('../components/settings/ProjectAutonomySection', () => ({
  default: () => <div data-testid="autonomy" />,
}));
vi.mock('../components/settings/ProductOwnerSection', () => ({
  default: () => <div data-testid="product-owner" />,
}));
vi.mock('../components/settings/ProjectGoalsSection', () => ({
  default: () => <div data-testid="project-goals" />,
}));
vi.mock('../components/settings/ProjectSetupStatus', () => ({
  default: () => <div data-testid="setup-status" />,
}));
vi.mock('../components/settings/ProductionDatabaseSection', () => ({
  default: () => <div data-testid="database" />,
}));
vi.mock('../components/settings/ProductionDomainSection', () => ({
  default: () => <div data-testid="production-domain" />,
}));
vi.mock('../components/settings/ProductionEmailSection', () => ({
  default: () => <div data-testid="production-email" />,
}));
vi.mock('../components/settings/ProjectBillingSettings', () => ({
  default: () => <div data-testid="project-billing" />,
}));
vi.mock('../components/settings/ProjectEmailLogoSection', () => ({ default: () => null }));

const appState: any = { projects: [], refreshProjects: vi.fn(() => Promise.resolve()) };
vi.mock('../context/AppContext', () => ({ useApp: () => appState }));

import ProjectSettingsScreen from './ProjectSettingsScreen';

function mount() {
  const container = document.createElement('div');
  document.body.appendChild(container);
  return { container, root: createRoot(container) };
}

async function flush() {
  for (let i = 0; i < 4; i += 1) {
    await new Promise((r) => setTimeout(r, 0));
    for (let j = 0; j < 8; j += 1) await Promise.resolve();
    flushSync(() => undefined);
  }
}

describe('ProjectSettingsScreen — feature request approval toggle', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('defaults off and persists voting.enabled via updateProject', async () => {
    const project = { id: 'p1', name: 'Acme', color: '#6366f1', githubRepo: '' };
    const { container, root } = mount();
    flushSync(() =>
      root.render(
        <ProjectSettingsScreen route={{ params: { projectId: 'p1', project } }} navigation={{}} />,
      ),
    );
    await flush();

    const toggle = container.querySelector(
      '[data-testid="project-voting-enabled-p1"]',
    ) as HTMLInputElement;
    expect(toggle).toBeTruthy();
    expect(toggle.checked).toBe(false);

    toggle.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await flush();

    expect(apiMocks.updateProject).toHaveBeenCalledWith('p1', { voting: { enabled: true } });
    flushSync(() => root.unmount());
  });
});

describe('ProjectSettingsScreen, Production signals', () => {
  it('links to the settings of the production signals', async () => {
    const project = { id: 'p1', name: 'Acme' };
    const navigate = vi.fn();
    const { container, root } = mount();
    flushSync(() =>
      root.render(
        <ProjectSettingsScreen
          route={{ params: { projectId: 'p1', project } }}
          navigation={{ navigate }}
        />,
      ),
    );
    await flush();
    const link = container.querySelector('[data-testid="project-settings-signals"]')!;
    expect(link.textContent).toContain('Production signals');
    link.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(navigate).toHaveBeenCalledWith('SignalsSettings', { projectId: 'p1', project });
    flushSync(() => root.unmount());
    document.body.innerHTML = '';
  });
});

describe('ProjectSettingsScreen, Autonomy', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('is there only for a project created with the self-running option', async () => {
    for (const [autonomy, count] of [
      [undefined, 0],
      [{ enabled: false }, 1],
    ] as const) {
      const project = { id: 'p1', name: 'Acme', autonomy };
      const { container, root } = mount();
      flushSync(() =>
        root.render(
          <ProjectSettingsScreen
            route={{ params: { projectId: 'p1', project } }}
            navigation={{}}
          />,
        ),
      );
      await flush();
      expect(container.querySelectorAll('[data-testid="autonomy"]')).toHaveLength(count);
      expect(container.querySelectorAll('[data-testid="product-owner"]')).toHaveLength(count);
      expect(container.querySelectorAll('[data-testid="project-goals"]')).toHaveLength(count);
      expect(container.querySelectorAll('[data-testid="setup-status"]')).toHaveLength(count);
      expect(container.querySelectorAll('[data-testid="production-domain"]')).toHaveLength(count);
      expect(container.querySelectorAll('[data-testid="production-email"]')).toHaveLength(count);
      expect(container.querySelectorAll('[data-testid="project-billing"]')).toHaveLength(count);
      flushSync(() => root.unmount());
    }
  });
});

describe('ProjectSettingsScreen — No Guardrails toggle', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('defaults off and persists noGuardrails.enabled via updateProject', async () => {
    const project = { id: 'p1', name: 'Acme', color: '#6366f1', githubRepo: '' };
    const { container, root } = mount();
    flushSync(() =>
      root.render(
        <ProjectSettingsScreen route={{ params: { projectId: 'p1', project } }} navigation={{}} />,
      ),
    );
    await flush();

    const toggle = container.querySelector(
      '[data-testid="project-no-guardrails-enabled-p1"]',
    ) as HTMLInputElement;
    expect(toggle).toBeTruthy();
    expect(toggle.checked).toBe(false);

    toggle.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await flush();

    expect(apiMocks.updateProject).toHaveBeenCalledWith('p1', { noGuardrails: { enabled: true } });
    flushSync(() => root.unmount());
  });

  it('is hidden on workflow projects', async () => {
    const project = { id: 'p2', name: 'Ops', color: '#6366f1', githubRepo: '', mode: 'workflow' };
    const { container, root } = mount();
    flushSync(() =>
      root.render(
        <ProjectSettingsScreen route={{ params: { projectId: 'p2', project } }} navigation={{}} />,
      ),
    );
    await flush();
    expect(container.querySelector('[data-testid="project-no-guardrails-enabled-p2"]')).toBeNull();
    flushSync(() => root.unmount());
  });
});

describe('ProjectSettingsScreen — commit as my GitHub account toggle', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('defaults off and persists commitAsOwner.enabled via updateProject', async () => {
    const project = { id: 'p1', name: 'Acme', color: '#6366f1', githubRepo: 'me/acme' };
    const { container, root } = mount();
    flushSync(() =>
      root.render(
        <ProjectSettingsScreen route={{ params: { projectId: 'p1', project } }} navigation={{}} />,
      ),
    );
    await flush();

    const toggle = container.querySelector(
      '[data-testid="project-commit-as-owner-p1"]',
    ) as HTMLInputElement;
    expect(toggle).toBeTruthy();
    expect(toggle.checked).toBe(false);

    toggle.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await flush();

    expect(apiMocks.updateProject).toHaveBeenCalledWith('p1', {
      commitAsOwner: { enabled: true },
    });
    flushSync(() => root.unmount());
  });
});

describe('ProjectSettingsScreen — epic manager thread', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('has no switch for running epics through a manager thread', async () => {
    const project = { id: 'p1', name: 'Acme', color: '#6366f1', githubRepo: 'me/acme' };
    const { container, root } = mount();
    flushSync(() =>
      root.render(
        <ProjectSettingsScreen route={{ params: { projectId: 'p1', project } }} navigation={{}} />,
      ),
    );
    await flush();

    expect(container.querySelector('[data-testid="project-orchestrated-epics-p1"]')).toBeNull();
    expect(container.textContent).not.toContain('Run epics through a manager thread');
    flushSync(() => root.unmount());
  });
});

describe('ProjectSettingsScreen — repeated finding check threshold', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('loads the threshold and saves an edit', async () => {
    const project = { id: 'p1', name: 'Acme', color: '#6366f1', githubRepo: '' };
    const { container, root } = mount();
    flushSync(() =>
      root.render(
        <ProjectSettingsScreen route={{ params: { projectId: 'p1', project } }} navigation={{}} />,
      ),
    );
    await flush();
    expect(apiMocks.getFindingCheckSettings).toHaveBeenCalledWith('p1');
    const input = container.querySelector(
      '[data-testid="project-finding-check-threshold-p1"]',
    ) as HTMLInputElement;
    expect(input.value).toBe('3');

    input.value = '4';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await flush();
    (
      container.querySelector(
        '[data-testid="project-finding-check-threshold-save-p1"]',
      ) as HTMLButtonElement
    ).click();
    await flush();
    expect(apiMocks.setFindingCheckThreshold).toHaveBeenCalledWith('p1', 4);
    root.unmount();
  });
});
