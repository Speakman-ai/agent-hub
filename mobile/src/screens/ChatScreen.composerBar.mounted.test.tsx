/**
 * The composer chip row (Sessions and the panel chips) sits in the same column
 * as the transcript. With the keyboard open and a long transcript, the row must
 * keep its height: only the transcript gives up space. In chats with a model
 * pill, the pill shares that row instead of stacking a second one.
 */
import { describe, expect, it } from 'vitest';
import { chatSession as session, loadChatScreen } from './chatScreenTestHarness';

const {
  React,
  act,
  TestRenderer,
  ChatScreen,
  app: appState,
} = await loadChatScreen({
  components: {
    // Render the toolbar slot so the row ChatScreen hands the composer is mounted.
    MessageInput: { default: ({ toolbarStart }: any) => toolbarStart ?? null },
  },
  app: { sessionModel: 'claude-sonnet-5-6' },
});

const flatten = (style: any): Record<string, unknown> =>
  Array.isArray(style) ? Object.assign({}, ...style.map(flatten)) : (style ?? {});

const mount = async (props: Record<string, unknown>) => {
  let renderer!: ReturnType<typeof TestRenderer.create>;
  await act(async () => {
    renderer = TestRenderer.create(React.createElement(ChatScreen as any, props), {
      createNodeMock: () => ({ scrollToEnd() {}, scrollToIndex() {}, scrollToOffset() {} }),
    });
  });
  return renderer;
};
const byTestId = (scope: any, id: string) =>
  (scope.root ?? scope).findAll((n: any) => n.props.testID === id && typeof n.type === 'string');

// Width the composer leaves for the row: screen minus MessageInput's 12pt padding each side.
const rowWidth = (screenWidth: number) => screenWidth - 24;
const IPHONE_SE_WIDTH = 320;
const IPHONE_PRO_MAX_WIDTH = 440;

describe('ChatScreen composer chip row', () => {
  it('never shrinks the Sessions row in the Server Agent chat', async () => {
    const app = appState as any;
    app.activeSessionId = 's1';
    app.sessions = [{ ...session, session_mode: 'hub' }];
    app.messages = Array.from({ length: 40 }, (_, i) => ({
      id: `m${i}`,
      session_id: 's1',
      role: 'assistant',
      content: `m${i}`,
    }));
    const renderer = await mount({ embedded: true, simple: true, channels: true });
    const rows = byTestId(renderer, 'composer-tools-row');
    expect(rows.length).toBe(1);
    const row = rows[0];
    // Sessions and the model pill are on one row, not two stacked rows.
    expect(byTestId(row, 'composer-panels-bar').length).toBe(1);
    expect(byTestId(row, 'hub-model-picker').length).toBe(1);
    expect(byTestId(renderer, 'composer-panels-bar').length).toBe(1);
    const bar = byTestId(row, 'composer-panels-bar')[0];
    expect(byTestId(bar, 'open-spawned-sessions').length).toBe(1);
    expect(byTestId(bar, 'hub-model-picker').length).toBe(0);

    // The row never gives up height to the transcript.
    const rowStyle = flatten(row.props.style);
    expect(rowStyle).toMatchObject({ flexDirection: 'row', flexShrink: 0 });

    // The chips give up width and scroll; the model pill stays pinned.
    const barStyle = flatten(bar.props.style);
    expect(bar.props.horizontal).toBe(true);
    expect(barStyle).toMatchObject({ flexShrink: 1 });
    const model = flatten(byTestId(row, 'hub-model-picker')[0].props.style);
    expect(model.flexShrink).toBe(0);

    // Both fit on an iPhone SE and a Pro Max: the pill's widest plus the chips'
    // minimum (room for the Sessions button) stays inside the row.
    const minChips = barStyle.minWidth as number;
    const maxModel = model.maxWidth as number;
    const gap = rowStyle.gap as number;
    expect(minChips).toBeGreaterThanOrEqual(72);
    for (const width of [IPHONE_SE_WIDTH, IPHONE_PRO_MAX_WIDTH]) {
      expect(minChips + gap + maxModel).toBeLessThanOrEqual(rowWidth(width));
    }
    renderer.unmount();
  });

  it('keeps the standalone chip row in project chats without a model pill', async () => {
    const app = appState as any;
    app.activeSessionId = 's1';
    // An Orchestrate project chat shows Sessions but has no model pill.
    app.sessions = [{ ...session, session_mode: 'orchestrate' }];
    app.messages = [];
    const renderer = await mount({});
    expect(byTestId(renderer, 'composer-tools-row').length).toBe(0);
    expect(byTestId(renderer, 'hub-model-picker').length).toBe(0);
    const bars = byTestId(renderer, 'composer-panels-bar');
    expect(bars.length).toBe(1);
    expect(flatten(bars[0].props.style)).toMatchObject({ flexGrow: 0, flexShrink: 0 });
    renderer.unmount();
  });
});
