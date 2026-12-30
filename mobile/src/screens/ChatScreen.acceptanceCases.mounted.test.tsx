/**
 * Where the chat shows the acceptance cases of its session, and that it learns
 * of a list drafted while the app was away.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chatSession, loadChatScreen } from './chatScreenTestHarness';

const shown: { props: any } = { props: null };
const { React, act, TestRenderer, ChatScreen, app } = await loadChatScreen({
  components: {
    AcceptanceCasesCard: {
      default: (props: any) => {
        shown.props = props;
        return null;
      },
    },
  },
});

let view: import('react-test-renderer').ReactTestRenderer;
const element = (props = {}) => React.createElement(ChatScreen as any, props);
const show = async (session: Record<string, unknown>, props = {}) => {
  app.sessions = [{ ...chatSession, ...session }];
  await act(async () => {
    view = TestRenderer.create(element(props));
  });
};

beforeEach(() => {
  shown.props = null;
  app.connected = true;
});
afterEach(() => act(() => view.unmount()));

describe('acceptance cases in the chat', () => {
  it('shows the list of the session, and nothing without one', async () => {
    await show({ acceptance_case_state: 'draft' });
    expect(shown.props).toMatchObject({
      variant: 'chat',
      source: { sessionId: 's1' },
      canEdit: true,
    });
    act(() => view.unmount());
    shown.props = null;
    await show({ acceptance_case_state: 'none' });
    expect(shown.props).toBeNull();
  });

  it('is not part of the messaging shell', async () => {
    await show({ acceptance_case_state: 'draft' }, { embedded: true, simple: true });
    expect(shown.props).toBeNull();
  });

  it('reads the session again when the connection comes back', async () => {
    const applySessionRow = vi.fn();
    app.applySessionRow = applySessionRow;
    await show({ acceptance_case_state: 'none' });
    for (const connected of [false, true]) {
      app.connected = connected;
      await act(async () => view.update(element({ focusRequest: connected ? 2 : 1 })));
    }
    expect(applySessionRow).toHaveBeenCalledTimes(1);
  });
});
