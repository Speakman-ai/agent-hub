/**
 * Mounts ChatScreen for tests with every component it imports stubbed. The stub
 * list is read from ChatScreen's own imports, so a new panel is stubbed without
 * touching any test. A test passes `components` only for the ones it observes.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { vi } from 'vitest';

type ModuleExports = Record<string, unknown>;

const nothing = () => null;
const children = (props: any) => props.children ?? null;

/** Runtime export names imported by `source`, keyed by module specifier. */
export function runtimeImports(source: string): Map<string, string[]> {
  const imports = new Map<string, string[]>();
  const file = ts.createSourceFile('source.tsx', source, ts.ScriptTarget.Latest, false);
  for (const node of file.statements) {
    if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier)) continue;
    const clause = node.importClause;
    if (!clause || clause.isTypeOnly) continue;
    const specifier = node.moduleSpecifier.text;
    const names = imports.get(specifier) ?? [];
    if (clause.name) names.push('default');
    const bindings = clause.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) {
      throw new Error(
        `chatScreenTestHarness cannot stub "import * as" from ${specifier}; use named imports.`,
      );
    }
    for (const element of bindings?.elements ?? []) {
      if (!element.isTypeOnly) names.push((element.propertyName ?? element.name).text);
    }
    if (names.length) imports.set(specifier, names);
  }
  return imports;
}

function stubExport(name: string): unknown {
  if (/^[A-Z]\w*Context$/.test(name)) return { Provider: children };
  if (name === 'default' || /^[A-Z]/.test(name)) return nothing;
  return vi.fn();
}

/** Stub exports for each component module `source` imports, keyed by specifier. */
export function componentStubs(
  source: string,
  overrides: Record<string, ModuleExports> = {},
): Map<string, ModuleExports> {
  const stubs = new Map<string, ModuleExports>();
  for (const [specifier, names] of runtimeImports(source)) {
    if (!specifier.startsWith('../components/')) continue;
    stubs.set(specifier, Object.fromEntries(names.map((name) => [name, stubExport(name)])));
  }
  for (const [component, exports] of Object.entries(overrides)) {
    const stub = stubs.get(`../components/${component}`);
    if (!stub) {
      throw new Error(
        `ChatScreen does not import ../components/${component}; remove or rename its test stub.`,
      );
    }
    Object.assign(stub, exports);
  }
  return stubs;
}

const defaultComponents = (): Record<string, ModuleExports> => ({
  PreviewChatLayout: { default: children },
  WindowKeyboardAvoidingView: { default: children },
  SessionForwardCard: {
    createOpenForwardScanner: () => ({ scan: async () => [], reset: () => {} }),
    useDockedForwards: () => [],
  },
});

export const chatSession = {
  id: 's1',
  agent_id: 'a1',
  name: 'Fix PET warning',
  use_worktree: 1,
  worktree_path: '/wt/s1',
  worktree_branch: 'feature/pet',
  session_mode: 'chat',
};

/**
 * Registers the stubs and loads ChatScreen. `app` backs `useApp()`; tests mutate
 * it between renders.
 */
export async function loadChatScreen({
  components = {},
  app: appOverrides = {},
  finalize = {},
}: {
  /** Exports to replace, keyed by file name under `components/`. */
  components?: Record<string, ModuleExports>;
  app?: Record<string, unknown>;
  /** Merged over the idle result of `useFinalizeRunPoll`. */
  finalize?: Record<string, unknown>;
} = {}) {
  const source = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), 'ChatScreen.tsx'),
    'utf8',
  );
  const merged = defaultComponents();
  for (const [name, exports] of Object.entries(components)) {
    merged[name] = { ...merged[name], ...exports };
  }
  for (const [specifier, exports] of componentStubs(source, merged)) {
    vi.doMock(specifier, () => exports);
  }

  const icons = runtimeImports(source).get('lucide-react-native') ?? [];
  vi.doMock('lucide-react-native', () => Object.fromEntries(icons.map((name) => [name, nothing])));
  vi.doMock('react-native', () => ({
    ActivityIndicator: 'ActivityIndicator',
    View: 'View',
    Text: 'Text',
    FlatList: 'FlatList',
    ScrollView: 'ScrollView',
    TouchableOpacity: 'TouchableOpacity',
    StyleSheet: { create: (s: any) => s, hairlineWidth: 1 },
    Alert: { alert: vi.fn() },
    AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
    Platform: { OS: 'ios', select: (o: any) => o.ios },
    Keyboard: { addListener: () => ({ remove() {} }), dismiss() {} },
  }));
  vi.doMock('react-native-safe-area-context', () => ({ SafeAreaView: 'SafeAreaView' }));
  vi.doMock('@react-navigation/native', () => ({
    useNavigation: () => ({ navigate: vi.fn(), setOptions: vi.fn(), addListener: () => () => {} }),
    useFocusEffect: () => {},
  }));
  vi.doMock('../hooks/useFinalizeRunPoll', () => ({
    useFinalizeRunPoll: () => ({
      status: null,
      phase: null,
      phases: null,
      run: null,
      qaProgress: null,
      refresh: vi.fn(),
      ...finalize,
    }),
  }));
  vi.doMock('../hooks/useSessionCommittable', () => ({ useSessionCommittable: () => true }));
  vi.doMock('../utils/api', () => ({
    api: new Proxy(
      {},
      { get: (_t, key) => (key === 'then' ? undefined : vi.fn(async () => ({}))) },
    ),
  }));
  vi.doMock('../utils/auth', () => ({
    getAuthRecord: () => null,
    isHostedTerminalEnabled: () => true,
    subscribeHostedTerminal: () => () => {},
  }));

  const app: Record<string, any> = {
    agents: [{ id: 'a1', name: 'Dev', project_id: 'p1' }],
    activeAgent: { id: 'a1', name: 'Dev', projectId: 'p1' },
    activeAgentId: 'a1',
    activeSessionId: 's1',
    sessions: [chatSession],
    projects: [{ id: 'p1', name: 'Proj', gitHost: 'agenthub' }],
    messages: [],
    isProcessing: false,
    connected: true,
    ...appOverrides,
  };
  vi.doMock('../context/AppContext', () => ({
    useApp: () =>
      new Proxy(app, {
        get: (target, key: string) => {
          if (key in target) return target[key];
          if (key.startsWith('handle') || key.startsWith('set') || key.startsWith('dismiss')) {
            return vi.fn();
          }
          if (/Nonce|Tick/.test(key)) return 0;
          if (/^(thinking|streaming|sessionRoundProcessing)/.test(key)) return null;
          return {};
        },
      }),
  }));

  // React picks its build from NODE_ENV on first import, and `act` needs the
  // development one.
  const originalNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'development';
  try {
    const React = await import('react');
    const { act, default: TestRenderer } = await import('react-test-renderer');
    const ChatScreen = (await import('./ChatScreen')).default;
    return { React, act, TestRenderer, ChatScreen, app };
  } finally {
    process.env.NODE_ENV = originalNodeEnv;
  }
}
