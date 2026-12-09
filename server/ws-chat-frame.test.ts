import { describe, expect, it } from 'vitest';
import {
  clientChatFrameForHandleChat,
  foldManualRulesIntoContent,
  normalizeManualRules,
} from './ws-chat-frame.js';
import { manualRuleNames } from './session-rules.js';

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

describe('manualRules on a client chat frame', () => {
  it('folds picked rules into the text as rule tokens and drops the field', () => {
    expect(
      clientChatFrameForHandleChat({
        ...base,
        content: 'Ship it',
        manualRules: [' style/react ', 'release notes', 'style/react', '', 7],
      }),
    ).toEqual({
      ...base,
      content:
        'Ship it\n\n@[style\\/react](rule:style/react) @[release notes](rule:release%20notes)',
    });
  });

  it('does not repeat a rule the text already carries', () => {
    const content = 'Ship @[style\\/react](rule:style/react)';
    expect(
      clientChatFrameForHandleChat({ ...base, content, manualRules: ['style/react'] }),
    ).toEqual({ ...base, content });
  });

  it('drops a malformed or empty field without touching the text', () => {
    expect(clientChatFrameForHandleChat({ ...base, manualRules: 'style/react' })).toEqual(base);
    expect(clientChatFrameForHandleChat({ ...base, manualRules: [] })).toEqual(base);
  });

  it('caps the number and length of names', () => {
    const many = Array.from({ length: 50 }, (_, i) => `r${i}`);
    expect(normalizeManualRules(['x'.repeat(201), ...many])).toEqual(many.slice(0, 20));
  });

  it("round-trips through the resolver's reading of the text", () => {
    const content = foldManualRulesIntoContent('Go', ['docs/naïve (v)', 'personal:terse']);
    expect(manualRuleNames(content, ['docs/naïve (v)', 'personal:terse'])).toEqual([
      'docs/naïve (v)',
      'personal:terse',
    ]);
  });
});
