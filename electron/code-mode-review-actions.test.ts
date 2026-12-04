import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { createEditorBridge, type EditorBridgeTarget } from './code-mode-editor-bridge.js';
import { createHubFindingReplies, createReviewActions } from './code-mode-review-actions.js';
import { readCommitFile } from './code-mode-turn-snapshot.js';

const TARGET: EditorBridgeTarget = {
  sessionId: 's1',
  hubUrl: 'https://hub.example.com/',
  projectId: 'p',
};

function hubFetch(status: number, body: unknown) {
  return vi.fn(
    async (_url: string | URL | Request, _init?: RequestInit) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      }),
  );
}

describe('createHubFindingReplies', () => {
  it("posts the reply to the session's Hub with the key main holds", async () => {
    const fetch = hubFetch(201, {
      reply: {
        id: 'r1',
        kind: 'dispute',
        body: 'Checked upstream',
        author: 'ryan',
        createdAt: 1_000,
      },
    });
    const post = createHubFindingReplies({ getKey: () => 'ahub_key', fetch });
    expect(await post(TARGET, 'thread/1', 'dispute', 'Checked upstream')).toEqual({
      ok: true,
      value: {
        id: 'r1',
        kind: 'dispute',
        body: 'Checked upstream',
        author: 'ryan',
        createdAt: '1970-01-01T00:00:01.000Z',
      },
    });
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe(
      'https://hub.example.com/api/sessions/s1/finalize-findings/thread%2F1/replies',
    );
    expect(init?.method).toBe('POST');
    expect((init?.headers as Record<string, string>)['X-API-Key']).toBe('ahub_key');
    expect(JSON.parse(String(init?.body))).toEqual({ body: 'Checked upstream', kind: 'dispute' });
  });

  it("returns the Hub's own error text when it refuses", async () => {
    const post = createHubFindingReplies({
      getKey: () => '',
      fetch: hubFetch(404, {
        error: 'finding_not_found',
        message: 'This review finding is no longer on the Hub.',
      }),
    });
    expect(await post(TARGET, 'f1', 'reply', 'hi')).toEqual({
      ok: false,
      error: 'refused',
      message: 'This review finding is no longer on the Hub.',
    });
  });

  it('reports an unreachable Hub', async () => {
    const post = createHubFindingReplies({
      getKey: () => '',
      fetch: vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      }),
    });
    expect(await post(TARGET, 'f1', 'reply', 'hi')).toMatchObject({
      ok: false,
      error: 'unavailable',
      message: 'Could not reach the Hub: ECONNREFUSED',
    });
  });
});

describe('review requests over the editor bridge', () => {
  function setup() {
    const postReply = vi.fn(
      async (_t: EditorBridgeTarget, _id: string, kind: 'reply' | 'dispute', body: string) => ({
        ok: true as const,
        value: { id: 'r1', kind, body, author: 'ryan', createdAt: '2026-12-04T10:00:00.000Z' },
      }),
    );
    const onReplied = vi.fn();
    const readFile = vi.fn(async () => ({ kind: 'text' as const, text: 'old\n' }));
    const askAgent = vi.fn((_sessionId: string, _prompt: unknown) => ({ ok: true as const }));
    const bridge = createEditorBridge({
      focusPanelTab: () => true,
      loadContext: async () => ({ sessionId: 's1', card: null, epicId: null }),
      askAgent,
      review: createReviewActions({
        postReply,
        folderOf: (id) => (id === 's1' ? '/work/s1' : null),
        onReplied,
        readCommitFile: readFile,
      }),
      newToken: () => 'tok',
    });
    bridge.register(TARGET);
    return { bridge, postReply, onReplied, readFile, askAgent };
  }

  it('records a reply and a dispute for the window session, then polls the Hub', async () => {
    const { bridge, postReply, onReplied } = setup();
    expect(
      await bridge.handle('tok', { type: 'replyFinding', findingId: 'f1', body: ' On it ' }),
    ).toEqual({
      status: 200,
      body: {
        ok: true,
        reply: {
          id: 'r1',
          kind: 'reply',
          body: 'On it',
          author: 'ryan',
          createdAt: '2026-12-04T10:00:00.000Z',
        },
      },
    });
    await bridge.handle('tok', { type: 'disputeFinding', findingId: 'f1', reason: 'Checked' });
    expect(postReply.mock.calls.map((c) => [c[0].sessionId, c[1], c[2], c[3]])).toEqual([
      ['s1', 'f1', 'reply', 'On it'],
      ['s1', 'f1', 'dispute', 'Checked'],
    ]);
    expect(onReplied).toHaveBeenCalledWith('s1');
  });

  it('refuses a dispute without a reason and a bad finding id before calling the Hub', async () => {
    const { bridge, postReply } = setup();
    expect(
      await bridge.handle('tok', { type: 'disputeFinding', findingId: 'f1', reason: '  ' }),
    ).toMatchObject({
      status: 400,
      body: { ok: false, error: 'bad-request', message: expect.stringMatching(/needs a reason/) },
    });
    expect(
      await bridge.handle('tok', { type: 'replyFinding', findingId: '../x', body: 'hi' }),
    ).toMatchObject({
      status: 400,
    });
    expect(postReply).not.toHaveBeenCalled();
  });

  it("passes a Hub refusal back with the Hub's message", async () => {
    const bridge = createEditorBridge({
      focusPanelTab: () => true,
      loadContext: async () => ({ sessionId: 's1', card: null, epicId: null }),
      review: createReviewActions({
        postReply: async () => ({ ok: false, error: 'refused', message: 'Session not found.' }),
        folderOf: () => '/work/s1',
      }),
      newToken: () => 'tok',
    });
    bridge.register(TARGET);
    expect(
      await bridge.handle('tok', { type: 'replyFinding', findingId: 'f1', body: 'hi' }),
    ).toEqual({
      status: 409,
      body: { ok: false, error: 'refused', message: 'Session not found.' },
    });
  });

  it('puts a prompt with its code into the composer', async () => {
    const { bridge, askAgent } = setup();
    const selection = {
      path: 'src/a.ts',
      startLine: 2,
      endLine: 2,
      languageId: 'typescript',
      text: 'x',
    };
    expect(await bridge.handle('tok', { type: 'askAgent', prompt: 'Fix it', selection })).toEqual({
      status: 200,
      body: { ok: true },
    });
    expect(await bridge.handle('tok', { type: 'askAgent', prompt: 'No code' })).toMatchObject({
      status: 200,
    });
    expect(askAgent.mock.calls).toEqual([
      ['s1', { prompt: 'Fix it', selection }],
      ['s1', { prompt: 'No code' }],
    ]);
    expect(await bridge.handle('tok', { type: 'askAgent', prompt: ' ' })).toMatchObject({
      status: 400,
    });
  });

  it('reads a file at the reviewed commit from the window folder', async () => {
    const { bridge, readFile } = setup();
    expect(
      await bridge.handle('tok', { type: 'reviewedFile', commit: 'abcdef1', path: 'src/a.ts' }),
    ).toEqual({ status: 200, body: { ok: true, file: { kind: 'text', text: 'old\n' } } });
    expect(readFile).toHaveBeenCalledWith('/work/s1', 'abcdef1', 'src/a.ts');
    expect(
      await bridge.handle('tok', { type: 'reviewedFile', commit: 'HEAD~1', path: 'src/a.ts' }),
    ).toMatchObject({ status: 400 });
  });
});

describe('readCommitFile', () => {
  let repo: string;
  const ENV = { ...process.env, AGENT_HUB_SESSION_ID: '', AGENT_HUB_PROTECT_SESSION_BRANCH: '' };
  const sh = (...args: string[]) =>
    execFileSync('git', args, { cwd: repo, env: ENV, encoding: 'utf8' }).trim();

  beforeEach(() => {
    repo = mkdtempSync(path.join(os.tmpdir(), 'review-file-'));
    sh('init', '-q', '-b', 'main');
    sh('config', 'user.email', 'dev@example.com');
    sh('config', 'user.name', 'Dev');
    writeFileSync(path.join(repo, 'a.ts'), 'reviewed\n');
    sh('add', '.');
    sh('commit', '-qm', 'reviewed');
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  it('returns the file as committed, absent for a missing path, null for an unknown commit', async () => {
    const sha = sh('rev-parse', 'HEAD');
    writeFileSync(path.join(repo, 'a.ts'), 'edited since\n');
    expect(await readCommitFile(repo, sha, 'a.ts')).toEqual({ kind: 'text', text: 'reviewed\n' });
    expect(await readCommitFile(repo, sha, 'nope.ts')).toEqual({ kind: 'absent' });
    expect(await readCommitFile(repo, 'deadbeef00', 'a.ts')).toBeNull();
  });
});
