/**
 * Every tour step's `data-tour` anchor must be rendered by a real surface, so
 * moving or deleting a control fails here instead of silently breaking a tour.
 * Add a surface below when a tour points at a component not rendered yet.
 */
import { cleanup, render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import AppTopBar from '../components/AppTopBar';
import MessageInput from '../components/MessageInput';
import FinalizeAutomationSelect from '../components/finalize/FinalizeAutomationSelect';
import { TOURS } from './tours';

// The real switcher loads group labels from the API; its wrapper carries the anchor.
vi.mock('../components/ProjectSwitcher', () => ({ default: () => <button>Project</button> }));
vi.mock('../utils/api.js', () => ({ api: { updateSession: vi.fn() } }));

const project = { id: 'p1', name: 'Alpha', agents: [{ id: 'a1', role: 'lead' }] };

const SURFACES: Record<string, () => void> = {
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
};

function renderedAnchors(): Map<string, string> {
  const found = new Map<string, string>();
  for (const [surface, renderSurface] of Object.entries(SURFACES)) {
    renderSurface();
    document.querySelectorAll<HTMLElement>('[data-tour]').forEach((el) => {
      found.set(el.dataset.tour!, surface);
    });
    cleanup();
  }
  return found;
}

describe('tour anchors', () => {
  const found = renderedAnchors();
  const steps = Object.values(TOURS).flatMap((t) =>
    t.steps.filter((s) => s.anchor).map((s) => ({ tour: t.id, step: s.id, anchor: s.anchor! })),
  );

  it.each(steps)('$tour/$step: data-tour="$anchor" is rendered', ({ anchor }) => {
    expect([...found.keys()]).toContain(anchor);
  });
});
