import { describe, expect, it } from 'vitest';
import {
  createSessionForwardTracker,
  extractForwardBlocks,
  forwardSuggestedMode,
  initialSessionForwardMode,
  projectDefaultSessionMode,
  resolveForwardProjectId,
  resolveForwardTarget,
  sessionForwardModesFor,
  sessionForwardStorageKey,
} from './extractForwardBlocks.js';

const PAYLOAD = {
  projectId: 'app',
  agentId: 'ada',
  name: 'Fix login',
  summary: 'Repair the expired-session redirect.',
  prompt: 'The login redirect drops the return path. Fix it and add a test.',
  mode: 'push',
};

function fence(body: unknown): string {
  return '```agenthub:forward\n' + JSON.stringify(body) + '\n```';
}

describe('extractForwardBlocks', () => {
  it('pulls a fenced card out of the surrounding prose', () => {
    const { strippedText, forwards } = extractForwardBlocks(
      `Handing this off.\n\n${fence(PAYLOAD)}\n\nI will stay here.`,
    );
    expect(forwards).toHaveLength(1);
    expect(forwards[0]).toMatchObject({
      projectId: 'app',
      agentId: 'ada',
      name: 'Fix login',
      mode: 'push',
      summary: 'Repair the expired-session redirect.',
    });
    expect(forwards[0].forwardId).toMatch(/^fwd-/);
    expect(strippedText).toBe('Handing this off.\n\nI will stay here.');
    expect(strippedText).not.toContain('agenthub:forward');
  });

  it('parses an XML card and keeps a prompt that contains a code fence', () => {
    const body = {
      ...PAYLOAD,
      prompt: 'Apply this:\n```ts\nconst n = 1;\n```\nthen test it.',
    };
    const text = `<agenthub:forward>${JSON.stringify(body)}</agenthub:forward>`;
    const { strippedText, forwards } = extractForwardBlocks(`Before\n${text}\nAfter`);
    expect(forwards[0].prompt).toContain('```ts');
    expect(strippedText).toBe('Before\n\nAfter');
  });

  it('leaves a partial fence and a nameless payload in the text', () => {
    const partial = '```agenthub:forward\n' + JSON.stringify(PAYLOAD);
    expect(extractForwardBlocks(partial).forwards).toEqual([]);
    expect(extractForwardBlocks(partial).strippedText).toBe(partial);
    const nameless = fence({ summary: 'no ids' });
    expect(extractForwardBlocks(nameless).forwards).toEqual([]);
    expect(extractForwardBlocks(nameless).strippedText).toContain('agenthub:forward');
  });

  it('defaults an unknown mode and ignores lookalike tokens', () => {
    const { forwards } = extractForwardBlocks(fence({ ...PAYLOAD, mode: 'scoping' }));
    expect(forwards[0].mode).toBe('manual');
    expect(extractForwardBlocks(fence({ ...PAYLOAD, mode: 'consult' })).forwards[0].mode).toBe(
      'consult',
    );
    expect(extractForwardBlocks('See agenthub:forwarding for the old notes.').forwards).toEqual([]);
    expect(
      extractForwardBlocks('```agenthub:forward:answer\n' + JSON.stringify(PAYLOAD) + '\n```')
        .forwards,
    ).toEqual([]);
  });

  it('reuses a supplied id so a reload finds the same card', () => {
    const { forwards } = extractForwardBlocks(fence({ ...PAYLOAD, id: 'fix-login-1' }));
    expect(forwards[0].forwardId).toBe('fix-login-1');
  });

  it('reads an epic manager block that names the prompt "brief" and omits projectId', () => {
    const text = fence({
      cardId: '9f842dd1-dc98-40ca-ab80-a79d1dd9ebb9',
      agentId: 'demo-app-dev',
      brief: 'Finish pin-setting visibility and assignment for survey jobs.',
    });
    const { forwards, strippedText } = extractForwardBlocks(text);
    expect(forwards).toHaveLength(1);
    expect(forwards[0]).toMatchObject({
      projectId: '',
      agentId: 'demo-app-dev',
      cardId: '9f842dd1-dc98-40ca-ab80-a79d1dd9ebb9',
      prompt: 'Finish pin-setting visibility and assignment for survey jobs.',
    });
    expect(strippedText).toBe('');
  });

  it('prefers prompt over brief and still needs an agent', () => {
    const both = extractForwardBlocks(fence({ ...PAYLOAD, brief: 'ignored' })).forwards[0];
    expect(both.prompt).toBe(PAYLOAD.prompt);
    expect(extractForwardBlocks(fence({ brief: 'no agent' })).forwards).toEqual([]);
  });
});

describe('resolveForwardProjectId', () => {
  it("keeps the block's project and otherwise uses the agent's", () => {
    const lookup = (id: string) => (id === 'ada' ? 'app' : null);
    expect(resolveForwardProjectId({ projectId: 'other', agentId: 'ada' }, lookup)).toBe('other');
    expect(resolveForwardProjectId({ projectId: '', agentId: 'ada' }, lookup)).toBe('app');
    expect(resolveForwardProjectId({ projectId: '', agentId: 'ghost' }, lookup)).toBe('');
  });
});

describe('resolveForwardTarget', () => {
  const HUB = 'https://Hub.example.com/';
  const KEY = 'hub~0123456789ab~';
  const link = (projectId: string) => ({ hubUrl: HUB, projectId, gateway: true });

  it('maps Hub ids in a desktop-linked chat to the linked local project and agent', () => {
    const projects = [
      { id: 'agent-hub-local', remoteLink: link('agent-hub') },
      { id: 'other-local', remoteLink: link('other') },
    ];
    const agents = [
      { id: `${KEY}agent-hub-dev`, projectId: 'agent-hub-local' },
      { id: `${KEY}other-dev`, projectId: 'other-local' },
    ];
    const ctx = { chatProjectId: 'agent-hub-local', projects, agents };
    expect(resolveForwardTarget({ projectId: 'agent-hub', agentId: 'agent-hub-dev' }, ctx)).toEqual(
      { projectId: 'agent-hub-local', agentId: `${KEY}agent-hub-dev` },
    );
    // A block that names no project resolves through the Hub agent's row.
    expect(resolveForwardTarget({ projectId: '', agentId: 'other-dev' }, ctx)).toEqual({
      projectId: 'other-local',
      agentId: `${KEY}other-dev`,
    });
    // Another project on the same Hub.
    expect(resolveForwardTarget({ projectId: 'other', agentId: 'other-dev' }, ctx)).toEqual({
      projectId: 'other-local',
      agentId: `${KEY}other-dev`,
    });
  });

  it('prefers the linked project over an archived local copy with the Hub id', () => {
    const projects = [
      // The pre-link copy keeps the id the Hub project uses.
      { id: 'agent-hub' },
      { id: 'agent-hub-2', remoteLink: link('agent-hub') },
    ];
    const agents = [
      { id: 'agent-hub-dev', projectId: 'agent-hub' },
      { id: `${KEY}agent-hub-dev`, projectId: 'agent-hub-2' },
    ];
    expect(
      resolveForwardTarget(
        { projectId: 'agent-hub', agentId: 'agent-hub-dev' },
        { chatProjectId: 'agent-hub-2', projects, agents },
      ),
    ).toEqual({ projectId: 'agent-hub-2', agentId: `${KEY}agent-hub-dev` });
  });

  it('leaves ids unchanged when the chat is not gateway-linked', () => {
    const projects = [{ id: 'app' }, { id: 'agent-hub-2', remoteLink: link('app') }];
    const agents = [{ id: 'ada', projectId: 'app' }];
    expect(
      resolveForwardTarget(
        { projectId: 'app', agentId: 'ada' },
        { chatProjectId: 'app', projects, agents },
      ),
    ).toEqual({ projectId: 'app', agentId: 'ada' });
    expect(resolveForwardTarget({ projectId: '', agentId: 'ada' }, { projects, agents })).toEqual({
      projectId: 'app',
      agentId: 'ada',
    });
    // A link without the gateway flag is not served by the Hub.
    expect(
      resolveForwardTarget(
        { projectId: 'app', agentId: 'ada' },
        {
          chatProjectId: 'x',
          projects: [{ id: 'x', remoteLink: { hubUrl: HUB, projectId: 'app', gateway: false } }],
          agents,
        },
      ),
    ).toEqual({ projectId: 'app', agentId: 'ada' });
  });
});

describe('session forward modes', () => {
  it('offers only Consult for a workflow project and the ship levels otherwise', () => {
    expect(sessionForwardModesFor(true, 'manual')).toEqual(['consult']);
    expect(sessionForwardModesFor(false, 'consult')).toEqual(['manual', 'review', 'push', 'merge']);
    // Project list not loaded yet: the suggestion is the only hint.
    expect(sessionForwardModesFor(null, 'consult')).toEqual(['consult']);
    expect(sessionForwardModesFor(null, 'push')).toEqual(['manual', 'review', 'push', 'merge']);
  });

  it('falls back to the first allowed mode when the suggestion does not fit', () => {
    expect(initialSessionForwardMode(['consult'], 'merge')).toBe('consult');
    expect(initialSessionForwardMode(['manual', 'review', 'push', 'merge'], 'push')).toBe('push');
  });

  it('flags a block that named no known mode', () => {
    const { mode: _omit, ...noMode } = PAYLOAD;
    expect(extractForwardBlocks(fence(noMode)).forwards[0]).toMatchObject({
      mode: 'manual',
      modeDefaulted: true,
    });
    expect(
      extractForwardBlocks(fence({ ...PAYLOAD, mode: 'scoping' })).forwards[0].modeDefaulted,
    ).toBe(true);
    expect(extractForwardBlocks(fence(PAYLOAD)).forwards[0].modeDefaulted).toBeUndefined();
  });

  it('resolves the project default: consult for workflow, the stored level, else Build', () => {
    expect(projectDefaultSessionMode({ mode: 'workflow', defaultSessionMode: 'merge' })).toBe(
      'consult',
    );
    expect(projectDefaultSessionMode({ defaultSessionMode: 'review' })).toBe('review');
    expect(projectDefaultSessionMode({ defaultSessionMode: 'bogus' })).toBe('manual');
    expect(projectDefaultSessionMode({})).toBe('manual');
    expect(projectDefaultSessionMode(null)).toBe('manual');
  });

  it('suggests the project default only when the block named no mode', () => {
    const project = { defaultSessionMode: 'push' };
    expect(forwardSuggestedMode({ mode: 'manual', modeDefaulted: true }, project)).toBe('push');
    expect(forwardSuggestedMode({ mode: 'review' }, project)).toBe('review');
    // Project not loaded yet: keep the placeholder until it is.
    expect(forwardSuggestedMode({ mode: 'manual', modeDefaulted: true }, undefined)).toBe('manual');
    expect(
      forwardSuggestedMode({ mode: 'manual', modeDefaulted: true }, { mode: 'workflow' }),
    ).toBe('consult');
  });
});

describe('sessionForwardStorageKey', () => {
  const base = {
    owner: 'https://hub.test|user-1',
    sessionId: 'chat-1',
    messageId: 'm-1',
    forwardId: 'fwd-1',
    occurrence: 0,
  };

  it('separates the same card id across messages, chats, accounts and occurrences', () => {
    const key = sessionForwardStorageKey(base);
    expect(key).toBeTruthy();
    expect(sessionForwardStorageKey({ ...base })).toBe(key);
    for (const change of [
      { messageId: 'm-2' },
      { sessionId: 'chat-2' },
      { owner: 'https://hub.test|user-2' },
      { owner: 'https://other.test|user-1' },
      { occurrence: 1 },
    ]) {
      expect(sessionForwardStorageKey({ ...base, ...change })).not.toBe(key);
    }
  });

  it('returns null without a chat and message to anchor to', () => {
    expect(sessionForwardStorageKey({ ...base, messageId: null })).toBeNull();
    expect(sessionForwardStorageKey({ ...base, sessionId: undefined })).toBeNull();
  });
});

describe('createSessionForwardTracker', () => {
  it('hands a text-derived card to the later explicit event exactly once', () => {
    const tracker = createSessionForwardTracker([
      { type: 'assistant_text' },
      { type: 'session_forward', forwardId: 'fwd-1' },
    ]);
    expect(tracker.takenByEvent('fwd-1', 0)).toBe(true);
    expect(tracker.takenByEvent('fwd-1', 0)).toBe(false);
    expect(tracker.takenByEvent('fwd-2', 0)).toBe(false);
  });

  it('ignores explicit events that came before the text', () => {
    const tracker = createSessionForwardTracker([
      { type: 'session_forward', forwardId: 'fwd-1' },
      { type: 'assistant_text' },
    ]);
    expect(tracker.takenByEvent('fwd-1', 1)).toBe(false);
  });

  it('numbers repeat occurrences of one id', () => {
    const tracker = createSessionForwardTracker([]);
    expect(tracker.occurrence('fwd-1')).toBe(0);
    expect(tracker.occurrence('fwd-1')).toBe(1);
    expect(tracker.occurrence('fwd-2')).toBe(0);
  });
});
