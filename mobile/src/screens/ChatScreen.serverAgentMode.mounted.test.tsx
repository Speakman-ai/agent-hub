/**
 * The Server Agent's ChatScreen mode, shared by Channels and the Full Hub
 * Server Agent screen: Actions menu, inline forward cards, normal composer.
 */
import { describe, expect, it, vi } from 'vitest';
import { chatSession as session, loadChatScreen } from './chatScreenTestHarness';

const seen = { input: [] as any[], inline: [] as any[], dock: [] as any[] };
const recordingProvider = (values: any[]) => ({
  Provider: ({ value, children }: any) => {
    values.push(value);
    return children ?? null;
  },
});

const {
  React,
  act,
  TestRenderer,
  ChatScreen,
  app: appState,
} = await loadChatScreen({
  components: {
    MessageInput: {
      default: (props: any) => {
        seen.input.push(props);
        return null;
      },
    },
    SessionArtifactsPanel: {
      default: () => React.createElement('View', { testID: 'artifacts-panel-mock' }),
    },
    SessionForwardCard: {
      SessionForwardDockContext: recordingProvider(seen.dock),
      SessionForwardInlineContext: recordingProvider(seen.inline),
    },
  },
});
const { SERVER_AGENT_CHAT_MODE } = await import('../utils/channelsShell');

describe('ChatScreen in Server Agent mode', () => {
  it('shows Actions, renders forwards inline and uses the normal composer', async () => {
    const app = appState as any;
    app.sessions = [{ ...session, session_mode: 'hub' }];
    let renderer!: ReturnType<typeof TestRenderer.create>;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(ChatScreen as any, { ...SERVER_AGENT_CHAT_MODE }),
        { createNodeMock: () => ({ scrollToEnd() {}, scrollToIndex() {}, scrollToOffset() {} }) },
      );
    });
    expect(
      renderer.root.findAll((n: any) => n.props.testID === 'toggle-mobile-actions').length,
    ).toBe(1);
    expect(seen.inline.at(-1)).toBe(true);
    expect(seen.dock.at(-1)).toBe(false);
    expect(seen.input.at(-1)?.consultMode).toBe(false);
    renderer.unmount();
  });
  it('renders no Actions button or sheet in Channels', async () => {
    const app = appState as any;
    app.sessions = [{ ...session, session_mode: 'hub' }];
    let renderer!: ReturnType<typeof TestRenderer.create>;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(ChatScreen as any, { ...SERVER_AGENT_CHAT_MODE, actionsMenu: false }),
        { createNodeMock: () => ({ scrollToEnd() {}, scrollToIndex() {}, scrollToOffset() {} }) },
      );
    });
    expect(
      renderer.root.findAll((n: any) => n.props.testID === 'toggle-mobile-actions'),
    ).toHaveLength(0);
    expect(JSON.stringify(renderer.toJSON())).not.toContain('Actions');
    expect(seen.input.at(-1)?.consultMode).toBe(false);
    renderer.unmount();
  });
  it('opens a presented artifact in Channels without an Actions button', async () => {
    const app = appState as any;
    app.sessions = [{ ...session, session_mode: 'hub' }];
    app.presentedArtifactBySession = { s1: { id: 'art-1', filename: 'report.pdf' } };
    let renderer!: ReturnType<typeof TestRenderer.create>;
    try {
      await act(async () => {
        renderer = TestRenderer.create(
          React.createElement(ChatScreen as any, { ...SERVER_AGENT_CHAT_MODE, actionsMenu: false }),
          {
            createNodeMock: () => ({ scrollToEnd() {}, scrollToIndex() {}, scrollToOffset() {} }),
          },
        );
      });
      expect(
        renderer.root.findAll((n: any) => n.props.testID === 'artifacts-panel-mock').length,
      ).toBeGreaterThan(0);
    } finally {
      delete app.presentedArtifactBySession;
      renderer?.unmount();
    }
  });
  it('renders no Clear chat button on the Server Agent chat', async () => {
    const app = appState as any;
    app.sessions = [{ ...session, session_mode: 'hub' }];
    let renderer!: ReturnType<typeof TestRenderer.create>;
    await act(async () => {
      renderer = TestRenderer.create(
        // A stale caller still passing the old prop must not bring the button back.
        React.createElement(ChatScreen as any, { ...SERVER_AGENT_CHAT_MODE, onClearChat: vi.fn() }),
        { createNodeMock: () => ({ scrollToEnd() {}, scrollToIndex() {}, scrollToOffset() {} }) },
      );
    });
    expect(renderer.root.findAll((n: any) => n.props.testID === 'hub-clear-chat')).toHaveLength(0);
    expect(JSON.stringify(renderer.toJSON())).not.toContain('Clear chat');
    renderer.unmount();
  });
});
