import { describe, expect, it } from 'vitest';
import { cardOriginDeepLink, cardOriginLabel } from './captureCard.js';
import { safeCaptureDeepLink, todoOriginLabel } from './captureTodo.js';
import {
  applyNewestSlackPage,
  applyOlderSlackPage,
  buildSlackCardDraft,
  buildSlackSessionSeed,
  buildSlackTodoDraft,
  SLACK_USER_SCOPES,
  slackAppCreateUrl,
  slackOlderBoundary,
  type SlackMessageWire,
} from './slackInbox.js';

const msg = (n: number, over: Partial<SlackMessageWire> = {}): SlackMessageWire => ({
  ts: `170000000${n}.000100`,
  threadTs: null,
  channelId: 'C123',
  channelName: null,
  userName: 'Ana',
  isSelf: false,
  text: `message ${n}`,
  replyCount: 0,
  fileCount: 0,
  permalink: `https://acme.slack.com/archives/C123/p${n}`,
  ...over,
});
const connection = { id: 'conn-1', teamId: 'T1', teamName: 'Acme' };

describe('message paging', () => {
  it('drops a message deleted from the newest page and keeps older ones', () => {
    const view = { messages: [msg(1), msg(2), msg(3), msg(4)], hasOlder: true };
    const next = applyNewestSlackPage(view, {
      messages: [msg(2), msg(4), msg(5)],
      hasOlder: true,
    });
    expect(next).toEqual({ messages: [msg(1), msg(2), msg(4), msg(5)], hasOlder: true });
  });

  it('drops the oldest message when a complete read no longer has it', () => {
    const view = { messages: [msg(1), msg(2), msg(3)], hasOlder: false };
    const page = { messages: [msg(2), msg(3)], hasOlder: false };
    expect(applyNewestSlackPage(view, page)).toEqual(page);
  });

  it('restarts from the page when messages may be missing in between', () => {
    const view = { messages: [msg(1)], hasOlder: false };
    const page = { messages: [msg(5), msg(6)], hasOlder: true };
    expect(applyNewestSlackPage(view, page)).toEqual(page);
  });

  it('pages from the oldest loaded message, however long ago that was read', () => {
    let view = applyNewestSlackPage(null, { messages: [msg(4), msg(5)], hasOlder: true });
    view = applyOlderSlackPage(view, { messages: [msg(2), msg(3)], hasOlder: true }, msg(4).ts)!;
    for (let poll = 0; poll < 3; poll++) {
      view = applyNewestSlackPage(view, { messages: [msg(4), msg(5)], hasOlder: true });
    }
    expect(slackOlderBoundary(view)).toBe(msg(2).ts);
    view = applyOlderSlackPage(view, { messages: [msg(1)], hasOlder: false }, msg(2).ts)!;
    expect(view.messages).toEqual([1, 2, 3, 4, 5].map((n) => msg(n)));
    expect(slackOlderBoundary(view)).toBeNull();
  });

  it('ignores an older page the view no longer starts at', () => {
    const view = { messages: [msg(3)], hasOlder: true };
    expect(applyOlderSlackPage(view, { messages: [msg(1)], hasOlder: false }, msg(2).ts)).toBe(
      view,
    );
  });
});

describe('acting on a message', () => {
  it('tells the agent to answer a channel message in its thread, in the right workspace', () => {
    const { seed } = buildSlackSessionSeed({
      connection,
      conversation: '#support',
      message: msg(2),
    });
    expect(seed).toContain('slack.sh send conn-1 C123 --thread 1700000002.000100');
  });

  it('answers a DM in the conversation unless the message is in a thread', () => {
    const dm = { connection, conversation: 'Ana' };
    expect(buildSlackSessionSeed({ ...dm, message: msg(2) }).seed).not.toContain('--thread');
    expect(
      buildSlackSessionSeed({ ...dm, message: msg(2, { threadTs: '1700000001.000100' }) }).seed,
    ).toContain('--thread 1700000001.000100');
  });

  it('labels captures as Slack and links back to the message', () => {
    const context = { connection, conversation: '#support', message: msg(2) };
    const todo = buildSlackTodoDraft(context);
    expect(todoOriginLabel(todo)).toBe('From Slack');
    const { source } = buildSlackCardDraft(context);
    const card = { source_type: source.sourceType, source_meta: source.sourceMeta };
    expect(cardOriginLabel(card)).toBe('From Slack');
    expect(cardOriginDeepLink(card)).toBe('https://acme.slack.com/archives/C123/p2');
    expect(safeCaptureDeepLink('https://evilslack.com/x')).toBeNull();
    expect(safeCaptureDeepLink('https://slack.com.evil.test/x')).toBeNull();
  });
});

it('prefills the Slack app with user scopes only', () => {
  const manifest = JSON.parse(new URL(slackAppCreateUrl()).searchParams.get('manifest_json')!);
  expect(manifest.oauth_config.scopes).toEqual({ user: [...SLACK_USER_SCOPES] });
});
