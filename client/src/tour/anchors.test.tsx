/**
 * Every tour step's `data-tour` anchor must be rendered by a real surface, so
 * moving or deleting a control fails here instead of silently breaking a tour.
 * Add a surface below when a tour points at a component not rendered yet.
 */
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { useRef } from 'react';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import AppTopBar from '../components/AppTopBar';
import MessageInput from '../components/MessageInput';
import CodeViewOpenBrowserButton from '../components/CodeViewOpenBrowserButton';
import FinalizeAutomationSelect from '../components/finalize/FinalizeAutomationSelect';
import FinalizeButton from '../components/finalize/FinalizeButton';
import ChangesSidebar from '../components/codeview/ChangesTree';
import CodeViewFrame from '../components/codeview/CodeViewFrame';
import { useCodeView } from '../components/codeview/useCodeView';
import type { CodeViewApi } from '../components/codeview/codeViewModel';
import { TOURS } from './tours';

// The real switcher loads group labels from the API; its wrapper carries the anchor.
vi.mock('../components/ProjectSwitcher', () => ({ default: () => <button>Project</button> }));
// Every other call stays pending: the surfaces only need to mount.
vi.mock('../utils/api.js', () => ({
  api: new Proxy({ updateSession: vi.fn() } as Record<string, unknown>, {
    get: (target, name: string) => target[name] ?? (() => new Promise(() => undefined)),
  }),
}));
vi.mock('../utils/codeMode', () => ({
  codeModeAvailable: () => true,
  codeModeElsewhereReason: () => null,
}));

const HUB = 'https://hub.example.com';
const codeApi = {
  show: vi.fn(async () => ({ ok: true as const })),
  setRect: vi.fn(),
  close: vi.fn(async () => ({ ok: true as const })),
  getState: vi.fn(async () => ({ shown: null, visible: false, loaded: [] })),
  onState: vi.fn(() => () => undefined),
  snapshot: vi.fn(async () => []),
  files: vi.fn(async () => ({ ok: true as const })),
} as unknown as CodeViewApi;

/** The desktop Code view with the chat column beside the editor. */
function CodeModeSurface() {
  const controller = useCodeView({
    enabled: true,
    session: { id: 's1', project_id: 'p1' },
    projectId: 'p1',
    onSessionPage: true,
    insertIntoComposer: () => true,
    sendToAgent: () => undefined,
    notify: () => undefined,
    openView: () => undefined,
    openLog: () => undefined,
    api: codeApi,
    hubUrl: HUB,
  });
  const started = useRef(false);
  if (controller.offered && !started.current) {
    started.current = true;
    queueMicrotask(() => controller.setView('code'));
  }
  return (
    <CodeViewFrame controller={controller} epic={{}} onOpenView={() => undefined}>
      <div>chat</div>
    </CodeViewFrame>
  );
}

const project = { id: 'p1', name: 'Alpha', agents: [{ id: 'a1', role: 'lead' }] };

const SURFACES: Record<string, () => unknown> = {
  'app top bar': () =>
    render(
      <AppTopBar
        projects={[project] as never}
        activeProjectId="p1"
        onSelectProject={vi.fn()}
        sessions={[]}
        activeSessionId={null}
        onSelectSession={vi.fn()}
        onNewSession={vi.fn()}
        onLoadSessions={vi.fn()}
        view="chat"
        onViewChange={vi.fn()}
        onOpenSettings={vi.fn()}
        onToggleSidebar={vi.fn()}
      />,
    ),
  'chat composer': () =>
    render(
      <MessageInput
        onSend={vi.fn()}
        onCancel={() => {}}
        disabled={false}
        isProcessing={false}
        queueLength={0}
        agentColor="#4F46E5"
        skills={[]}
      />,
    ),
  'session automation select': () =>
    render(<FinalizeAutomationSelect sessionId="s1" session={{ finalize_automation: 'manual' }} />),
  'code mode frame': async () => {
    render(<CodeModeSurface />);
    await waitFor(() => expect(document.querySelector('[data-tour="code-chat"]')).not.toBeNull());
  },
  'code mode changes rail': () =>
    render(
      <ChangesSidebar api={codeApi} session={{ hubUrl: HUB, projectId: 'p1', sessionId: 's1' }} />,
    ),
  'code mode title bar browser': () =>
    render(
      <CodeViewOpenBrowserButton
        previewEvent={{ kind: 'preview' }}
        openUrl={null}
        showBrowser={async () => ({ ok: true })}
      />,
    ),
  'code mode title bar finalize': () =>
    render(<FinalizeButton variant="titlebar" projectId="p1" cardId={null} sessionId="s1" />),
};

async function renderedAnchors(): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  for (const [surface, renderSurface] of Object.entries(SURFACES)) {
    await renderSurface();
    // Let mount effects that load data settle before the surface is read.
    await act(async () => {
      await Promise.resolve();
    });
    document.querySelectorAll<HTMLElement>('[data-tour]').forEach((el) => {
      found.set(el.dataset.tour!, surface);
    });
    cleanup();
  }
  return found;
}

describe('tour anchors', () => {
  let found = new Map<string, string>();
  beforeAll(async () => {
    // The Changes rail and Finalize load from the server; nothing needs to answer.
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise(() => undefined)),
    );
    found = await renderedAnchors();
    vi.unstubAllGlobals();
  });
  const steps = Object.values(TOURS).flatMap((t) =>
    t.steps.filter((s) => s.anchor).map((s) => ({ tour: t.id, step: s.id, anchor: s.anchor! })),
  );

  it.each(steps)('$tour/$step: data-tour="$anchor" is rendered', ({ anchor }) => {
    expect([...found.keys()]).toContain(anchor);
  });
});
