import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createHash } from 'crypto';
import {
  collectWorktreeChanges,
  evaluateVerificationGate,
  fingerprintFiles,
  getSessionVerificationGate,
  recordVerificationEvidence,
  type RecordVerificationDeps,
  type VerificationEvidenceRow,
  type VerificationWorktreeIo,
} from './verification-evidence.js';
import {
  __resetVerificationTurnNotesForTests,
  noteVerificationGateAtTurnEnd,
  pendingVerificationNotice,
} from './verification-turn-note.js';
import type { FeatureEntry } from './feature-map.js';

const FEATURES_YAML = `version: 1
features:
  - id: kanban-board
    name: Kanban board
    route: /board
    steps: [Click New card and type a title]
    proof: [The card appears in To Do]
    paths: ['client/board/**']
  - id: wiki
    name: Wiki
    steps: [Open the wiki]
    proof: [Pages list renders]
    paths: ['client/wiki/**']
`;

/**
 * In-memory stand-in for a worktree: answers exactly the git commands the
 * module issues, with -z output the way git emits it, so no git process runs.
 */
class FakeRepo implements VerificationWorktreeIo {
  head = 'a'.repeat(40);
  private commits = 0;
  originHead: string | null = 'origin/main';
  mergeBases = new Map<string, string>([['origin/main', 'b'.repeat(40)]]);
  diffFails = false;
  hashFails = false;
  /** Contents at the merge base, and in the working tree. */
  base = new Map<string, string>();
  tree = new Map<string, string>();
  tracked = new Set<string>();
  calls: string[][] = [];

  constructor() {
    for (const [p, body] of [
      ['.agent-hub/features.yaml', FEATURES_YAML],
      ['client/board/Board.tsx', 'v1'],
      ['client/wiki/Wiki.tsx', 'v1'],
    ]) {
      this.base.set(p, body);
      this.tree.set(p, body);
      this.tracked.add(p);
    }
  }

  write(p: string, body: string): void {
    this.tree.set(p, body);
  }

  remove(p: string): void {
    this.tree.delete(p);
  }

  /** `git add -A && git commit`: tracks new files and moves HEAD; the working tree is unchanged. */
  commit(): void {
    for (const p of this.tree.keys()) this.tracked.add(p);
    this.commits++;
    this.head = String(this.commits).padStart(40, 'c');
  }

  async git(args: string[]): Promise<{ stdout: string; exitCode: number | null }> {
    this.calls.push(args);
    const ok = (stdout: string) => ({ stdout, exitCode: 0 });
    const fail = { stdout: '', exitCode: 128 };
    const [cmd, ...rest] = args;
    if (cmd === 'rev-parse' && rest[0] === 'HEAD') return ok(`${this.head}\n`);
    if (cmd === 'rev-parse' && rest.join(' ') === '--abbrev-ref origin/HEAD') {
      return this.originHead ? ok(`${this.originHead}\n`) : fail;
    }
    if (cmd === 'merge-base') {
      const sha = this.mergeBases.get(rest[1]);
      return sha ? ok(`${sha}\n`) : { stdout: '', exitCode: 1 };
    }
    if (cmd === 'diff') {
      if (this.diffFails) return fail;
      let out = '';
      const paths = new Set([...this.base.keys(), ...this.tracked]);
      for (const p of [...paths].sort()) {
        const before = this.base.get(p);
        const after = this.tree.get(p);
        if (before !== undefined && after === undefined) out += `D\0${p}\0`;
        else if (before === undefined && after !== undefined) out += `A\0${p}\0`;
        else if (before !== after) out += `M\0${p}\0`;
      }
      return ok(out);
    }
    if (cmd === 'ls-files') {
      const untracked = [...this.tree.keys()].filter((p) => !this.tracked.has(p)).sort();
      return ok(untracked.map((p) => `${p}\0`).join(''));
    }
    if (cmd === 'hash-object') {
      if (this.hashFails) return fail;
      const paths = rest.slice(rest.indexOf('--') + 1);
      const lines = paths.map((p) =>
        createHash('sha1')
          .update(this.tree.get(p) ?? '')
          .digest('hex'),
      );
      return ok(`${lines.join('\n')}\n`);
    }
    throw new Error(`FakeRepo: unexpected git ${args.join(' ')}`);
  }

  readFails = false;

  async exists(relPath: string): Promise<boolean> {
    return this.tree.has(relPath);
  }

  async readFile(relPath: string): Promise<Buffer> {
    if (this.readFails) throw new Error('EIO: i/o error');
    const body = this.tree.get(relPath);
    if (body === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return Buffer.from(body);
  }
}

let repo: FakeRepo;

beforeEach(() => {
  repo = new FakeRepo();
  __resetVerificationTurnNotesForTests();
});

function makeDeps(opts: { devServer?: boolean; worktree?: boolean } = {}) {
  const rows: VerificationEvidenceRow[] = [];
  const messages: Array<{ content: string; metadata: string }> = [];
  const session = {
    id: 's1',
    agent_id: 'dev',
    use_worktree: opts.worktree === false ? 0 : 1,
    worktree_path: '/wt/s1',
    code_changed_at: '2026-11-30',
  };
  const project = {
    id: 'p',
    prEnv: opts.devServer === false ? {} : { devServer: { startCommand: 'npm run dev' } },
  };
  const saveArtifact = vi.fn(async () => ({ id: 'art-1' }));
  let seq = 0;
  const deps = {
    stmts: {
      getSession: { get: () => session },
      getVerificationEvidenceBySession: {
        all: () => [...rows].reverse(),
      },
      insertVerificationEvidence: {
        run: (...a: unknown[]) => {
          const [id, session_id, artifact_id, feature_id, feature_name, proof, result] = a;
          rows.push({
            id,
            session_id,
            artifact_id,
            feature_id,
            feature_name,
            proof,
            result,
            commit_sha: a[7],
            fingerprint: a[8],
            note: a[9],
            created_by: a[10],
            created_at: `t${seq++}`,
          } as VerificationEvidenceRow);
        },
      },
      addMessage: {
        run: (...a: unknown[]) =>
          messages.push({ content: a[3] as string, metadata: a[7] as string }),
      },
      getMessageById: { get: () => undefined },
    },
    findAgent: () => ({ project }),
    worktreeIoFor: async () => repo,
    broadcast: vi.fn(),
    config: {},
    saveArtifact,
  } as unknown as RecordVerificationDeps & {
    stmts: { addMessage: never; getMessageById: never };
  };
  return { deps, rows, messages, saveArtifact };
}

const io = () => repo;

describe('collectWorktreeChanges / fingerprintFiles', () => {
  it('includes committed, modified and untracked files against the merge base', async () => {
    repo.write('client/board/Board.tsx', 'v2');
    repo.commit();
    repo.write('client/wiki/Wiki.tsx', 'dirty');
    repo.write('client/board/New.tsx', 'new');
    const c = await collectWorktreeChanges(io());
    expect(c.files.map((f) => f.path)).toEqual([
      'client/board/Board.tsx',
      'client/board/New.tsx',
      'client/wiki/Wiki.tsx',
    ]);
    expect(c.headSha).toBe(repo.head);
    expect(c.baseRef).toBe('origin/main');
  });

  it('keeps non-ASCII and control-character paths byte-for-byte from -z output', async () => {
    repo.write('client/board/café.ts', 'x');
    repo.commit();
    repo.write('client/board/tab\there.ts', 'y');
    repo.write('client/board/new\nline.ts', 'z');
    const c = await collectWorktreeChanges(io());
    expect(c.files.map((f) => f.path)).toEqual([
      'client/board/café.ts',
      'client/board/new\nline.ts',
      'client/board/tab\there.ts',
    ]);
    expect(repo.calls.find((a) => a[0] === 'diff')).toContain('-z');
    expect(repo.calls.find((a) => a[0] === 'ls-files')).toContain('-z');
  });

  it('reports a failed diff instead of an empty tracked diff', async () => {
    repo.diffFails = true;
    const c = await collectWorktreeChanges(io());
    expect(c.baseError).toContain('git diff');
  });

  it('uses the remote default branch when it is not main', async () => {
    repo.originHead = 'origin/trunk';
    repo.mergeBases = new Map([['origin/trunk', 'd'.repeat(40)]]);
    repo.write('client/board/Board.tsx', 'v2');
    const c = await collectWorktreeChanges(io());
    expect(c.baseRef).toBe('origin/trunk');
    expect(c.baseError).toBeNull();
    expect(c.files.map((f) => f.path)).toEqual(['client/board/Board.tsx']);
  });

  it('reports a missing base instead of an empty tracked diff', async () => {
    repo.originHead = null;
    repo.mergeBases = new Map();
    repo.write('client/board/Board.tsx', 'v2');
    const c = await collectWorktreeChanges(io());
    expect(c.baseSha).toBeNull();
    expect(c.baseError).toContain('no merge base');
    expect(c.baseError).toContain('origin/main');
  });

  it('a commit of the same tree keeps the fingerprint; a later edit changes it', async () => {
    repo.write('client/board/Board.tsx', 'v2');
    const before = await fingerprintFiles(io(), (await collectWorktreeChanges(io())).files);
    repo.commit();
    const afterCommit = await fingerprintFiles(io(), (await collectWorktreeChanges(io())).files);
    expect(afterCommit).toBe(before);
    repo.write('client/board/Board.tsx', 'v3');
    const afterEdit = await fingerprintFiles(io(), (await collectWorktreeChanges(io())).files);
    expect(afterEdit).not.toBe(before);
  });
});

describe('evaluateVerificationGate', () => {
  const feature: FeatureEntry = {
    id: 'kanban-board',
    name: 'Kanban board',
    aliases: [],
    description: null,
    route: '/board',
    steps: ['s'],
    proof: ['p'],
    paths: [],
  };
  const ev = (result: 'pass' | 'fail', fingerprint: string) => ({
    id: `${result}-${fingerprint}`,
    sessionId: 's1',
    featureId: 'kanban-board',
    featureName: 'Kanban board',
    proof: ['p'],
    result,
    commitSha: null,
    fingerprint,
    note: null,
    artifactId: null,
    artifactUrl: null,
    createdBy: null,
    createdAt: 't',
  });
  const touched = [{ feature, files: [], fingerprint: 'fp2' }];

  it('skips when nothing maps to a feature', () => {
    expect(evaluateVerificationGate({ touched: [], evidence: [], headSha: null }).skipReason).toBe(
      'no_mapped_changes',
    );
  });

  it('needs verification with no evidence, or only stale evidence', () => {
    expect(evaluateVerificationGate({ touched, evidence: [], headSha: null }).status).toBe(
      'needs_verification',
    );
    const stale = evaluateVerificationGate({
      touched,
      evidence: [ev('pass', 'fp1')],
      headSha: null,
    });
    expect(stale.status).toBe('needs_verification');
    expect(stale.features[0].state).toBe('stale');
  });

  it('fresh fail beats everything; fresh pass passes', () => {
    expect(
      evaluateVerificationGate({ touched, evidence: [ev('fail', 'fp2')], headSha: null }).status,
    ).toBe('failed');
    expect(
      evaluateVerificationGate({
        touched,
        evidence: [ev('pass', 'fp2'), ev('fail', 'fp2')],
        headSha: null,
      }).status,
    ).toBe('passed');
  });
});

describe('getSessionVerificationGate', () => {
  it('skips with a reason when the project has no preview', async () => {
    const { deps } = makeDeps({ devServer: false });
    const gate = await getSessionVerificationGate(deps, 's1');
    expect(gate?.status).toBe('skipped');
    expect(gate?.skipReason).toBe('no_preview');
    expect(gate?.message).toContain('no dev preview');
  });

  it('skips when the worktree has no feature map', async () => {
    repo.remove('.agent-hub/features.yaml');
    repo.commit();
    const { deps } = makeDeps();
    expect((await getSessionVerificationGate(deps, 's1'))?.skipReason).toBe('no_feature_map');
  });

  it('an unreadable feature map is reported as invalid, not as missing', async () => {
    repo.readFails = true;
    const { deps } = makeDeps();
    const gate = await getSessionVerificationGate(deps, 's1');
    expect(gate?.skipReason).toBe('feature_map_invalid');
    expect(gate?.message).toContain('EIO');
  });

  it('skips when the session has no worktree', async () => {
    const { deps } = makeDeps({ worktree: false });
    expect((await getSessionVerificationGate(deps, 's1'))?.skipReason).toBe('no_worktree');
  });

  it('surfaces an unresolvable base as its own skip reason, not no_mapped_changes', async () => {
    repo.originHead = null;
    repo.mergeBases = new Map();
    repo.write('client/board/Board.tsx', 'v2');
    const { deps } = makeDeps();
    const gate = await getSessionVerificationGate(deps, 's1');
    expect(gate?.skipReason).toBe('base_unresolved');
    expect(gate?.message).toContain('could not list');
  });

  it('a non-ASCII path still maps to its feature', async () => {
    repo.write('client/board/café.ts', 'x');
    repo.commit();
    const { deps } = makeDeps();
    const gate = await getSessionVerificationGate(deps, 's1');
    expect(gate?.features.map((f) => f.featureId)).toEqual(['kanban-board']);
    expect(gate?.features[0].changedPaths).toEqual(['client/board/café.ts']);
  });

  it('lists only the features whose files changed', async () => {
    repo.write('client/board/Board.tsx', 'v2');
    const { deps } = makeDeps();
    const gate = await getSessionVerificationGate(deps, 's1');
    expect(gate?.status).toBe('needs_verification');
    expect(gate?.features.map((f) => f.featureId)).toEqual(['kanban-board']);
    expect(gate?.features[0].steps).toEqual(['Click New card and type a title']);
  });
});

describe('recordVerificationEvidence', () => {
  it('stores the screenshot as an artifact and records feature, proof, result and sha', async () => {
    repo.write('client/board/Board.tsx', 'v2');
    const { deps, rows, saveArtifact } = makeDeps();
    const out = await recordVerificationEvidence(deps, {
      sessionId: 's1',
      feature: 'Kanban board',
      result: 'pass',
      note: 'card visible',
      screenshot: { body: Buffer.from('img'), contentType: 'image/jpeg' },
    });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(saveArtifact).toHaveBeenCalledWith(
      deps,
      expect.objectContaining({ filename: 'verify-kanban-board-pass.jpg' }),
    );
    expect(rows[0]).toMatchObject({
      feature_id: 'kanban-board',
      artifact_id: 'art-1',
      result: 'pass',
      note: 'card visible',
    });
    expect(out.evidence.proof).toEqual(['The card appears in To Do']);
    expect(out.evidence.commitSha).toBe(repo.head);
    expect(out.gate.status).toBe('passed');

    // Committing the verified tree keeps it verified.
    repo.commit();
    expect((await getSessionVerificationGate(deps, 's1'))?.status).toBe('passed');
    // Editing the feature again makes the evidence stale.
    repo.write('client/board/Board.tsx', 'v3');
    const gate = await getSessionVerificationGate(deps, 's1');
    expect(gate?.status).toBe('needs_verification');
    expect(gate?.features[0].state).toBe('stale');
  });

  it.each([
    ['proof', 'The card appears in To Do', 'The card appears in To Do with its assignee'],
    ['steps', 'Click New card and type a title', 'Press N and type a title'],
  ])('changing the feature %s after a pass requires verifying again', async (_k, from, to) => {
    repo.write('client/board/Board.tsx', 'v2');
    const { deps } = makeDeps();
    await recordVerificationEvidence(deps, {
      sessionId: 's1',
      feature: 'kanban-board',
      result: 'pass',
    });
    expect((await getSessionVerificationGate(deps, 's1'))?.status).toBe('passed');
    repo.write('.agent-hub/features.yaml', FEATURES_YAML.replace(from, to));
    const gate = await getSessionVerificationGate(deps, 's1');
    expect(gate?.status).toBe('needs_verification');
    expect(gate?.features[0].state).toBe('stale');
  });

  it('a failed hash probe never yields fresh evidence', async () => {
    repo.write('client/board/Board.tsx', 'v2');
    const { deps, rows } = makeDeps();
    await recordVerificationEvidence(deps, {
      sessionId: 's1',
      feature: 'kanban-board',
      result: 'pass',
    });
    repo.write('client/board/Board.tsx', 'v3');
    repo.hashFails = true;
    const gate = await getSessionVerificationGate(deps, 's1');
    expect(gate?.status).toBe('skipped');
    expect(gate?.skipReason).toBe('base_unresolved');
    const out = await recordVerificationEvidence(deps, {
      sessionId: 's1',
      feature: 'kanban-board',
      result: 'pass',
    });
    expect(out.ok).toBe(false);
    expect(rows).toHaveLength(1);
  });

  it('refuses to record when the session changes cannot be listed', async () => {
    repo.originHead = null;
    repo.mergeBases = new Map();
    const { deps, rows } = makeDeps();
    const out = await recordVerificationEvidence(deps, {
      sessionId: 's1',
      feature: 'kanban-board',
      result: 'pass',
    });
    expect(out.ok).toBe(false);
    expect(rows).toHaveLength(0);
  });

  it('a fail result fails the gate', async () => {
    repo.write('client/board/Board.tsx', 'v2');
    const { deps } = makeDeps();
    const out = await recordVerificationEvidence(deps, {
      sessionId: 's1',
      feature: 'kanban-board',
      result: 'fail',
    });
    expect(out.ok && out.gate.status).toBe('failed');
  });

  it('rejects an unknown feature', async () => {
    const { deps, rows } = makeDeps();
    const out = await recordVerificationEvidence(deps, {
      sessionId: 's1',
      feature: 'zzzz-nothing',
      result: 'pass',
    });
    expect(out.ok).toBe(false);
    expect(rows).toHaveLength(0);
  });
});

describe('noteVerificationGateAtTurnEnd', () => {
  it('posts the skip note once and sets no reminder', async () => {
    const { deps, messages } = makeDeps({ devServer: false });
    const d = {
      ...deps,
      addMessage: deps.stmts.addMessage,
      getMessageById: deps.stmts.getMessageById,
    };
    await noteVerificationGateAtTurnEnd('s1', d as never);
    await noteVerificationGateAtTurnEnd('s1', d as never);
    expect(messages).toHaveLength(1);
    expect(messages[0].content).toContain('Verification skipped');
    expect(JSON.parse(messages[0].metadata).kind).toBe('verification_gate');
    expect(pendingVerificationNotice('s1')).toBeNull();
  });

  it('leaves a next-turn reminder until the change is verified', async () => {
    repo.write('client/board/Board.tsx', 'v2');
    const { deps, messages } = makeDeps();
    const d = {
      ...deps,
      addMessage: deps.stmts.addMessage,
      getMessageById: deps.stmts.getMessageById,
    };
    await noteVerificationGateAtTurnEnd('s1', d as never);
    expect(pendingVerificationNotice('s1')).toContain('Kanban board');
    await recordVerificationEvidence(deps, {
      sessionId: 's1',
      feature: 'kanban-board',
      result: 'pass',
    });
    await noteVerificationGateAtTurnEnd('s1', d as never);
    expect(pendingVerificationNotice('s1')).toBeNull();
    expect(messages.map((m) => JSON.parse(m.metadata).status)).toEqual([
      'needs_verification',
      'passed',
    ]);
  });
});
