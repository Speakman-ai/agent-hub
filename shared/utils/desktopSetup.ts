/**
 * First-run setup for the desktop app: what an agent session needs on this
 * computer, and the optional editor extras. One pure function turns the facts
 * (which agent CLIs start, how they are signed in, whether an editor AI key or
 * an editor to import from exists) into the checklist rows, so the setup
 * screen, the chat panel's readiness row and any later surface agree.
 *
 * Agent chat and editor AI are separate: agent chat runs an agent CLI on this
 * computer; Tab completions and inline edit use a provider key from AI
 * providers. Neither stands in for the other, and the copy says so.
 */
import {
  engineLabel,
  MACHINE_REVIEW_ENGINES,
  type EngineStartFailureKind,
} from './engineStartFailure.js';

/** Engines first-run setup checks, in the order it lists them. */
export const SETUP_ENGINES = MACHINE_REVIEW_ENGINES;

export type SetupAuthState = 'signed_in' | 'api_key' | 'unknown';

/** One engine's start check on this computer. */
export type SetupEngineCheck =
  | { engine: string; status: 'ready'; auth: SetupAuthState }
  | { engine: string; status: EngineStartFailureKind };

/** Result of the optional test request, sent only when the user presses Test. */
export type SetupEngineTest = 'passed' | 'failed';

export interface DesktopSetupFacts {
  engines: SetupEngineCheck[];
  /** The engine the user picked for new local sessions, if any. */
  defaultEngine?: string | null;
  tests?: Record<string, SetupEngineTest>;
  providerKeyPresent: boolean;
  importSourceFound: boolean;
  /** Ignored by the rows; kept so callers can pass one facts object everywhere. */
  hubConnected?: boolean;
  platform?: string;
}

export type SetupRowId = 'agent-cli' | 'sign-in' | 'editor-ai' | 'import';

/**
 * `done`: in place. `action`: needs the user. `unknown`: no cheap check, a
 * test is offered. `waiting`: depends on an earlier row. `optional`: may be
 * left as is.
 */
export type SetupRowState = 'done' | 'action' | 'unknown' | 'waiting' | 'optional';

/** Where a settings step goes; the local UI's settings views. */
export type SetupSettingsView = 'settings:general' | 'settings:account' | 'settings:ai-providers';

export type SetupStep =
  | { kind: 'command'; label: string; command: string }
  | { kind: 'link'; label: string; url: string }
  | { kind: 'settings'; label: string; view: SetupSettingsView }
  | { kind: 'test'; label: string; engine: string }
  | { kind: 'import'; label: string };

export interface SetupRow {
  id: SetupRowId;
  title: string;
  state: SetupRowState;
  detail: string;
  steps: SetupStep[];
  /** Agent CLI row only: engines that start, for the default engine picker. */
  engineChoices?: string[];
}

export interface AgentChatReadiness {
  /** True: ready. False: blocked, see `row`. Unknown: may work, sign-in could not be checked. */
  ready: boolean | 'unknown';
  engine: string | null;
  /** The row that says what agent chat needs; null when ready. */
  row: SetupRow | null;
}

export interface DesktopSetupPlan {
  rows: SetupRow[];
  /** The engine new local sessions use: the user's pick when it starts. */
  engine: string | null;
  agentChat: AgentChatReadiness;
}

interface EngineGuide {
  page: string;
  install: { unix: string; windows?: string };
  signIn: string;
  apiKeyEnv: string;
}

/** From each CLI's official install and sign-in docs. */
export const ENGINE_GUIDES: Record<string, EngineGuide> = {
  'claude-code': {
    page: 'https://code.claude.com/docs/en/setup',
    install: {
      unix: 'curl -fsSL https://claude.ai/install.sh | bash',
      windows: 'irm https://claude.ai/install.ps1 | iex',
    },
    signIn: 'claude auth login',
    apiKeyEnv: 'ANTHROPIC_API_KEY',
  },
  'codex-cli': {
    page: 'https://developers.openai.com/codex/cli',
    install: { unix: 'npm install -g @openai/codex' },
    signIn: 'codex login',
    apiKeyEnv: 'OPENAI_API_KEY',
  },
  'cursor-agent': {
    page: 'https://cursor.com/cli',
    install: {
      unix: 'curl https://cursor.com/install -fsS | bash',
      windows: "irm 'https://cursor.com/install?win32=true' | iex",
    },
    signIn: 'cursor-agent login',
    apiKeyEnv: 'CURSOR_API_KEY',
  },
  'grok-cli': {
    page: 'https://docs.x.ai/build/overview',
    install: {
      unix: 'curl -fsSL https://x.ai/cli/unified/install.sh | bash',
      windows: 'irm https://x.ai/cli/unified/install.ps1 | iex',
    },
    signIn: 'grok',
    apiKeyEnv: 'XAI_API_KEY',
  },
};

function installCommand(engine: string, platform?: string): string | null {
  const guide = ENGINE_GUIDES[engine];
  if (!guide) return null;
  return platform === 'win32' ? (guide.install.windows ?? guide.install.unix) : guide.install.unix;
}

const starts = (c: SetupEngineCheck) => c.status === 'ready' || c.status === 'not_signed_in';
const signedIn = (c: SetupEngineCheck, tests: Record<string, SetupEngineTest>) =>
  c.status === 'ready' &&
  (c.auth === 'signed_in' || c.auth === 'api_key' || tests[c.engine] === 'passed');

/**
 * The engine new local sessions use: the user's pick when it starts, else the
 * first that starts and is signed in, else the first that starts.
 */
export function chooseSetupEngine(
  engines: SetupEngineCheck[],
  defaultEngine?: string | null,
  tests: Record<string, SetupEngineTest> = {},
): string | null {
  const picked = engines.find((c) => c.engine === defaultEngine);
  if (picked && starts(picked)) return picked.engine;
  return engines.find((c) => signedIn(c, tests))?.engine ?? engines.find(starts)?.engine ?? null;
}

function engineList(engines: string[]): string {
  const names = engines.map(engineLabel);
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

function agentCliRow(facts: DesktopSetupFacts): SetupRow {
  const startable = facts.engines.filter(starts).map((c) => c.engine);
  if (startable.length) {
    return {
      id: 'agent-cli',
      title: 'Agent CLI',
      state: 'done',
      detail: `Starts on this computer: ${engineList(startable)}.`,
      steps: [],
      engineChoices: startable,
    };
  }
  const broken = facts.engines.filter(
    (c) => c.status === 'broken_install' || c.status === 'failed_to_start',
  );
  const steps: SetupStep[] = [];
  let detail: string;
  if (broken.length) {
    detail = `${engineList(broken.map((c) => c.engine))} is installed but could not start. Reinstall it, then press Recheck.`;
    for (const c of broken) {
      const cmd = installCommand(c.engine, facts.platform);
      if (cmd)
        steps.push({ kind: 'command', label: `Reinstall ${engineLabel(c.engine)}`, command: cmd });
      steps.push({
        kind: 'link',
        label: `${engineLabel(c.engine)} install guide`,
        url: ENGINE_GUIDES[c.engine]?.page ?? '',
      });
    }
  } else {
    detail =
      'Agent chat needs an agent CLI on this computer. Install one of these in your terminal, then press Recheck. The editor works without one.';
    for (const engine of SETUP_ENGINES) {
      const cmd = installCommand(engine, facts.platform);
      if (cmd)
        steps.push({ kind: 'command', label: `Install ${engineLabel(engine)}`, command: cmd });
      steps.push({
        kind: 'link',
        label: `${engineLabel(engine)} install guide`,
        url: ENGINE_GUIDES[engine].page,
      });
    }
  }
  steps.push({
    kind: 'settings',
    label:
      facts.platform === 'darwin'
        ? 'Already installed? Apps opened from the Dock do not see your shell PATH. Set the CLI path in Settings > General.'
        : 'Already installed somewhere else? Set the CLI path in Settings > General.',
    view: 'settings:general',
  });
  return {
    id: 'agent-cli',
    title: 'Agent CLI',
    state: 'action',
    detail,
    steps: steps.filter((s) => s.kind !== 'link' || s.url),
    engineChoices: [],
  };
}

function signInRow(facts: DesktopSetupFacts, engine: string | null): SetupRow {
  const tests = facts.tests ?? {};
  const check = facts.engines.find((c) => c.engine === engine);
  if (!engine || !check || !starts(check)) {
    return {
      id: 'sign-in',
      title: 'Signed in',
      state: 'waiting',
      detail: 'Install an agent CLI first.',
      steps: [],
    };
  }
  const name = engineLabel(engine);
  const guide = ENGINE_GUIDES[engine];
  // Agent chat here uses the CLI's own sign-in on this computer, so the steps
  // point at the CLI. Settings only helps an engine with no sign-in command.
  const signInSteps: SetupStep[] = guide
    ? [
        {
          kind: 'command',
          label: `Run this in a terminal on this computer to sign in to ${name}, or set ${guide.apiKeyEnv}`,
          command: guide.signIn,
        },
      ]
    : [
        {
          kind: 'settings',
          label: `Sign in or add an API key for ${name} in Settings > Account`,
          view: 'settings:account',
        },
      ];
  if (check.status === 'not_signed_in') {
    return {
      id: 'sign-in',
      title: `Sign in to ${name}`,
      state: 'action',
      detail: `Local sessions use ${name} on this computer, and it is not signed in. Sign in, then press Recheck.`,
      steps: signInSteps,
    };
  }
  if (check.status === 'ready' && (check.auth === 'signed_in' || check.auth === 'api_key')) {
    return {
      id: 'sign-in',
      title: 'Signed in',
      state: 'done',
      detail:
        check.auth === 'api_key'
          ? `${name} has an API key on this computer.`
          : `${name} is signed in on this computer.`,
      steps: [],
    };
  }
  const test = tests[engine];
  if (test === 'passed') {
    return {
      id: 'sign-in',
      title: 'Signed in',
      state: 'done',
      detail: `${name} answered a test request.`,
      steps: [],
    };
  }
  if (test === 'failed') {
    return {
      id: 'sign-in',
      title: `Sign in to ${name}`,
      state: 'action',
      detail: `${name} did not answer a test request. It may not be signed in. Sign in, then test again.`,
      steps: [...signInSteps, { kind: 'test', label: 'Test again', engine }],
    };
  }
  return {
    id: 'sign-in',
    title: 'Signed in',
    state: 'unknown',
    detail: `${name} has no quick way to tell whether it is signed in. Test sends one short request to ${name} using your account.`,
    steps: [{ kind: 'test', label: 'Test', engine }, ...signInSteps],
  };
}

function editorAiRow(facts: DesktopSetupFacts): SetupRow {
  return {
    id: 'editor-ai',
    title: 'Editor AI (optional)',
    state: facts.providerKeyPresent ? 'done' : 'optional',
    detail: facts.providerKeyPresent
      ? 'A provider key is set for Tab completions and inline edit. Agent chat still needs an agent CLI.'
      : 'Add a provider key for Tab completions and inline edit in the editor. This key is only for those editor features. It is not needed for agent chat and does not replace an agent CLI.',
    steps: facts.providerKeyPresent
      ? []
      : [{ kind: 'settings', label: 'Add a key in AI providers', view: 'settings:ai-providers' }],
  };
}

function importRow(): SetupRow {
  return {
    id: 'import',
    title: 'Import editor settings (optional)',
    state: 'optional',
    detail:
      'Bring your settings, keybindings, snippets and extensions from Cursor or VS Code. You see a preview first.',
    steps: [{ kind: 'import', label: 'Import' }],
  };
}

export function desktopSetupSteps(facts: DesktopSetupFacts): DesktopSetupPlan {
  const tests = facts.tests ?? {};
  const engine = chooseSetupEngine(facts.engines, facts.defaultEngine, tests);
  const cli = agentCliRow(facts);
  const signIn = signInRow(facts, engine);
  const rows = [cli, signIn, editorAiRow(facts)];
  if (facts.importSourceFound) rows.push(importRow());
  let agentChat: AgentChatReadiness;
  if (cli.state !== 'done') agentChat = { ready: false, engine, row: cli };
  else if (signIn.state === 'done') agentChat = { ready: true, engine, row: null };
  else if (signIn.state === 'unknown') agentChat = { ready: 'unknown', engine, row: signIn };
  else agentChat = { ready: false, engine, row: signIn };
  return { rows, engine, agentChat };
}

/**
 * What agent chat needs for one session's engine: the same rows, with that
 * engine in place of the setup pick. A session on an engine that does not
 * start is blocked even when another engine would.
 */
export function agentChatReadinessFor(
  engine: string,
  facts: Omit<DesktopSetupFacts, 'defaultEngine'>,
): AgentChatReadiness {
  const check = facts.engines.find((c) => c.engine === engine);
  if (!check) return { ready: 'unknown', engine, row: null };
  if (!starts(check)) {
    const name = engineLabel(engine);
    const cmd = installCommand(engine, facts.platform);
    const steps: SetupStep[] = [];
    if (cmd) {
      steps.push({
        kind: 'command',
        label: `${check.status === 'not_installed' ? 'Install' : 'Reinstall'} ${name}`,
        command: cmd,
      });
    }
    if (ENGINE_GUIDES[engine]) {
      steps.push({ kind: 'link', label: `${name} install guide`, url: ENGINE_GUIDES[engine].page });
    }
    steps.push({
      kind: 'settings',
      label: 'Already installed? Set the CLI path in Settings > General.',
      view: 'settings:general',
    });
    return {
      ready: false,
      engine,
      row: {
        id: 'agent-cli',
        title: 'Agent CLI',
        state: 'action',
        detail:
          check.status === 'not_installed'
            ? `Agent chat in this session needs ${name}, which is not installed on this computer. The editor works without it.`
            : `${name} is installed but could not start. Reinstall it, then press Recheck.`,
        steps,
      },
    };
  }
  return desktopSetupSteps({ ...facts, defaultEngine: engine }).agentChat;
}

/**
 * First launch shows setup only in the desktop app's own local UI, with no
 * project yet and no Hub connected, and not after the user skipped or
 * finished it. Help > Set Up Agent Hub opens it regardless.
 */
export function shouldShowDesktopSetupOnLaunch(input: {
  localUi: boolean;
  hasProjects: boolean;
  hubConnected: boolean;
  dismissed: boolean;
}): boolean {
  return input.localUi && !input.hasProjects && !input.hubConnected && !input.dismissed;
}
