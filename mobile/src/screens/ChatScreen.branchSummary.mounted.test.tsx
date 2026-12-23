/**
 * The session's branch and ahead/behind stay visible in the chat header on
 * mobile, not only inside the Actions sheet.
 */
import { describe, expect, it } from 'vitest';
import { loadChatScreen } from './chatScreenTestHarness';

const branchControls: any[] = [];

const { React, act, TestRenderer, ChatScreen } = await loadChatScreen({
  components: {
    SessionBranchControl: {
      default: (props: any) => {
        branchControls.push(props);
        return null;
      },
    },
  },
});

describe('ChatScreen branch summary', () => {
  it('shows the branch summary while the Actions sheet is closed', async () => {
    branchControls.length = 0;
    await act(async () => {
      TestRenderer.create(React.createElement(ChatScreen, {}));
    });
    const summary = branchControls.filter((p) => p.summaryOnly);
    expect(summary.length).toBeGreaterThan(0);
    expect(summary[0]).toMatchObject({ projectId: 'p1', session: { id: 's1' } });
    // The switcher (no summaryOnly) only mounts inside the open Actions sheet.
    expect(branchControls.some((p) => !p.summaryOnly)).toBe(false);
  });
});
