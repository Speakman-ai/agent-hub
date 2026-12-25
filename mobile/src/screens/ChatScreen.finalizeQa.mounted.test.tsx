/** The running QA round shows after the chat's messages. */
import { describe, expect, it } from 'vitest';
import { loadChatScreen } from './chatScreenTestHarness';

const progress = { runId: 'r1', round: 1, mode: 'advisory', active: true, cases: [] };
const finalize = {
  qaProgress: progress,
  status: 'running',
  phase: 'tasks',
  run: { id: 'r1', status: 'running', phase: 'tasks' },
};

const { React, act, TestRenderer, ChatScreen } = await loadChatScreen({
  app: { messages: [{ id: 'm1', role: 'user', content: 'hi' }] },
  finalize,
});

async function listOf() {
  let tree: any;
  await act(async () => {
    tree = TestRenderer.create(React.createElement(ChatScreen, {}));
  });
  return tree.root.findAll((n: any) => n.type === 'FlatList')[0].props;
}

describe('ChatScreen Finalize QA', () => {
  it('puts the live round after the messages', async () => {
    const list = await listOf();
    const types = list.data.map((i: any) => i.type);
    expect(types.indexOf('finalize-qa-live')).toBe(types.lastIndexOf('message') + 1);
    const item = list.data.find((i: any) => i.type === 'finalize-qa-live');
    expect(list.renderItem({ item }).props).toMatchObject({ sessionId: 's1', progress });
  });
});
