import { describe, expect, it } from 'vitest';
import { clientChatFrameForHandleChat } from './ws-chat-frame.js';

const base = { type: 'chat', agentId: 'a1', sessionId: 's1', content: 'hi' };

describe('clientChatFrameForHandleChat', () => {
  it.each([
    '_fromQueue',
    '_existingMsgId',
    '_autoContinuation',
    '_skipUserMessagePersist',
    '_multiAgentInternal',
    '_desktopTurnSource',
    '_desktopTurnPerson',
    '_desktopSentFrom',
    '_autoResume',
    '_finalizeInternal',
    '_fromAutonomousDispatch',
    '_sessionPollerRun',
    'extraEnv',
  ])('drops %s from a client frame', (field) => {
    const out = clientChatFrameForHandleChat({ ...base, [field]: true });
    expect(out).not.toHaveProperty(field);
    expect(out).toMatchObject(base);
  });

  it('keeps the fields clients send', () => {
    const frame = { ...base, interrupt: true, images: [{ url: '/x' }] };
    expect(clientChatFrameForHandleChat(frame)).toEqual(frame);
  });

  it('maps the queued message to run now, only on an interrupt', () => {
    expect(
      clientChatFrameForHandleChat({ ...base, interrupt: true, interruptQueuedMessageId: 'q1' }),
    ).toEqual({ ...base, interrupt: true, _existingMsgId: 'q1' });
    expect(clientChatFrameForHandleChat({ ...base, interruptQueuedMessageId: 'q1' })).toEqual(base);
  });

  it('accepts the internal name for the interrupt id from older app builds', () => {
    expect(
      clientChatFrameForHandleChat({ ...base, interrupt: true, _existingMsgId: 'q1' }),
    ).toEqual({ ...base, interrupt: true, _existingMsgId: 'q1' });
    expect(
      clientChatFrameForHandleChat({ ...base, _existingMsgId: 'q1', _fromQueue: true }),
    ).toEqual(base);
  });
});
