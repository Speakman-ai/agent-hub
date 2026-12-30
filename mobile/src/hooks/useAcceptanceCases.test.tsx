import type { ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AcceptanceCaseSource, ReviewedCaseList } from '@shared/utils/acceptanceCaseReview';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const TestRenderer = (await import('react-test-renderer')).default;
const { act } = TestRenderer;

const mocks = vi.hoisted(() => ({
  api: {
    getAcceptanceCases: vi.fn(),
    putAcceptanceCases: vi.fn(),
    approveAcceptanceCases: vi.fn(),
    markAcceptanceCasesNotNeeded: vi.fn(),
    draftAcceptanceCases: vi.fn(),
  },
  app: { connected: true },
}));
vi.mock('react-native', () => ({
  AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
}));
vi.mock('../context/AppContext', () => ({ useApp: () => mocks.app }));

const { useAcceptanceCases } = await import('@shared/hooks/useAcceptanceCases');
const { useEventsMissed } = await import('./useEventsMissed');
const { caseListEvents, subscribeToCaseList } = await import('../utils/caseListEvents');

const { api } = mocks;
const CARD = { projectId: 'p1', cardId: 'c1' };
const SESSION = { sessionId: 's1' };
const list = (revision: number, over: Partial<ReviewedCaseList> = {}): ReviewedCaseList => ({
  state: 'draft',
  planId: 'plan',
  projectId: 'p1',
  cardId: 'c1',
  sessionId: null,
  revision,
  cases: [],
  decision: null,
  noCasesReason: null,
  staleReason: null,
  staleAt: null,
  updatedAt: null,
  ...over,
});
const fail = (status: number, code: string, message = 'refused') =>
  Object.assign(new Error(`${status}: ${message}`), { status, code });

let hook: ReturnType<typeof useAcceptanceCases>;
let view: ReactTestRenderer;
function Probe({ source }: { source: AcceptanceCaseSource }) {
  const subscribeMissed = useEventsMissed();
  const subscribe = React.useCallback(
    (of: AcceptanceCaseSource, changed: () => void) => {
      const offs = [subscribeToCaseList(of, changed), subscribeMissed(changed)];
      return () => offs.forEach((off) => off());
    },
    [subscribeMissed],
  );
  hook = useAcceptanceCases(source, { api, subscribe });
  return null;
}
async function mount(source: AcceptanceCaseSource) {
  await act(async () => {
    view = TestRenderer.create(<Probe source={source} />);
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.app.connected = true;
  api.getAcceptanceCases.mockResolvedValue(list(3));
});
afterEach(() => act(() => view.unmount()));

describe('useAcceptanceCases', () => {
  it('loads the list, and again on board events of its own project only', async () => {
    await mount(CARD);
    expect(api.getAcceptanceCases).toHaveBeenCalledWith(CARD);
    expect(hook.list?.revision).toBe(3);
    api.getAcceptanceCases.mockResolvedValue(list(4, { state: 'approved' }));
    await act(async () => {
      caseListEvents.emit({ type: 'kanban_update', projectId: 'other' });
      caseListEvents.emit({ type: 'session-updated', sessionId: 's1' });
    });
    expect(api.getAcceptanceCases).toHaveBeenCalledTimes(1);
    await act(async () => caseListEvents.emit({ type: 'kanban_update', projectId: 'p1' }));
    expect(hook.list?.state).toBe('approved');
    act(() => view.unmount());
    caseListEvents.emit({ type: 'kanban_update', projectId: 'p1' });
    expect(api.getAcceptanceCases).toHaveBeenCalledTimes(2);
  });

  it("reads a session's list again on events of that session only", async () => {
    await mount(SESSION);
    api.getAcceptanceCases.mockResolvedValue(list(4, { state: 'approved' }));
    await act(async () => {
      caseListEvents.emit({ type: 'session-updated', sessionId: 'other' });
      caseListEvents.emit({ type: 'kanban_update', projectId: 'p1' });
    });
    expect(hook.list?.state).toBe('draft');
    await act(async () => caseListEvents.emit({ type: 'session-updated', sessionId: 's1' }));
    expect(hook.list?.state).toBe('approved');
  });

  it('reads it again when the connection comes back, and an older answer never wins', async () => {
    await mount(SESSION);
    const reconnect = async () => {
      for (const connected of [false, true]) {
        mocks.app.connected = connected;
        await act(async () => view.update(<Probe source={SESSION} />));
      }
    };
    api.getAcceptanceCases.mockResolvedValue(list(5));
    await reconnect();
    expect(hook.list?.revision).toBe(5);
    api.getAcceptanceCases.mockResolvedValue(list(4));
    await reconnect();
    expect(hook.list?.revision).toBe(5);
  });

  it('on a revision conflict shows the latest list and says nothing was saved', async () => {
    await mount(CARD);
    api.getAcceptanceCases.mockResolvedValue(list(7));
    api.approveAcceptanceCases.mockRejectedValue(fail(409, 'revision_conflict'));
    let result: string | undefined;
    await act(async () => {
      result = await hook.approve();
    });
    expect(result).toBe('conflict');
    expect(api.approveAcceptanceCases).toHaveBeenCalledWith(CARD, { expectedRevision: 3 });
    expect(hook.notice).toContain('nothing was saved');
    expect(hook.latestRevision()).toBe(7);
  });

  it("shows the server's reason without the status, and the list as it is now", async () => {
    await mount(CARD);
    api.getAcceptanceCases.mockResolvedValue(list(4, { state: 'drafting' }));
    api.draftAcceptanceCases.mockRejectedValue(
      fail(409, 'already_drafting', 'The cases are being drafted.'),
    );
    await act(async () => void (await hook.draft()));
    expect(hook.notice).toBe('The cases are being drafted.');
    expect(hook.list?.state).toBe('drafting');
  });

  it('asks before a redraft, and resends it confirmed', async () => {
    await mount(CARD);
    api.draftAcceptanceCases.mockRejectedValueOnce(fail(409, 'approved_needs_confirmation'));
    await act(async () => void (await hook.draft()));
    expect(hook.confirmRedraft).toBe(true);
    expect(hook.notice).toBeNull();
    api.draftAcceptanceCases.mockResolvedValue(list(4, { state: 'drafting' }));
    await act(async () => void (await hook.draft(true)));
    expect(api.draftAcceptanceCases).toHaveBeenLastCalledWith(CARD, {
      replaceApproved: true,
      expectedRevision: 3,
    });
    expect(hook.confirmRedraft).toBe(false);
    expect(hook.list?.state).toBe('drafting');
  });
});
