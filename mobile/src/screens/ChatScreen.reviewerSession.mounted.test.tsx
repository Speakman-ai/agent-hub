/**
 * A session the Finalize reviewer has joined renders like any other session:
 * no roster panel, advisor labels or multi-agent round banner.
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
  app: {
    sessionAgents: [
      { id: 'a1', name: 'Dev', role: 'executor' },
      { id: 'rev', participantId: 'p-rev', name: 'Reviewer', role: 'advisor' },
    ],
    sessionRoundProcessing: true,
  },
});

function collectText(node: any, out: string[] = []): string[] {
  if (node == null) return out;
  if (typeof node === 'string') {
    out.push(node);
    return out;
  }
  if (Array.isArray(node)) {
    for (const n of node) collectText(n, out);
    return out;
  }
  collectText(node.children, out);
  return out;
}

describe('ChatScreen with the reviewer in the session', () => {
  it('shows no multi-agent chrome', async () => {
    let renderer: any;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(ChatScreen, {}));
    });
    const text = collectText(renderer.toJSON()).join(' ');
    expect(branchControls.length).toBeGreaterThan(0);
    expect(text).not.toMatch(/multi-agent/i);
    expect(text).not.toMatch(/advisor/i);
    expect(text).not.toMatch(/\d+ agents/);
  });
});
