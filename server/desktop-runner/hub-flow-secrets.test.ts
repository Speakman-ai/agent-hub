import '../test/setup.js';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { getRequest } from '../test/helpers.js';
import { v4 as uuidv4 } from 'uuid';
import { getDb } from '../db.js';
import { createUser } from '../users-store.js';
import { submitSessionCredentialRequest } from '../session-credential-requests.js';
import { upsertUserSkillCredential } from '../skill-credentials-store.js';
import { readSkillCredentialsForFlow } from '../flow-secret-sources.js';
import { declaredSkillCredentialKeys } from '../skill-credentials-spawn.js';
import { resolveProjectSkillsDir, setProjectSkillsDataDir } from '../project-skill-paths.js';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { answerFlowSecret, createDesktopFlowSecretsHub } from './hub-flow-secrets.js';
import type { RunnerFlowSecretFrame } from '../../shared/utils/desktopRunnerProtocol.js';
import {
  parseHubToRunnerFrame,
  parseRunnerToHubFrame,
  encodeFrame,
} from '../../shared/utils/desktopRunnerProtocol.js';
import type { Project } from '../types.js';

// Brings up the databases the way the API tests do.
beforeAll(async () => {
  await getRequest();
});

const SECRET = 'hub-fixture-secret-9c1f';
const MACHINE = 'machine-a';

function owner(): string {
  return createUser({ username: `flow-${uuidv4()}@example.com`, passwordHash: 'x' }).id;
}

function session(ownerId: string, runner: 'desktop' | null = 'desktop', machine = MACHINE) {
  const id = `flow-secret-${uuidv4()}`;
  getDb()
    .prepare(
      `INSERT INTO sessions (id, agent_id, name, engine, model, use_worktree, ask_mode, owner_user_id, runner_kind, runner_machine_id)
       VALUES (?, 'agent-dev', 'Flow', 'claude-code', 'sonnet', 1, 0, ?, ?, ?)`,
    )
    .run(id, ownerId, runner, runner ? machine : null);
  return id;
}

function submit(sessionId: string, requestId = 'bank-login') {
  submitSessionCredentialRequest({
    sessionId,
    requestId,
    service: 'Bank',
    purpose: 'Run the login flow',
    ttlSeconds: 600,
    fields: [
      { key: 'username', label: 'User', type: 'username' },
      { key: 'password', label: 'Password', type: 'password' },
    ],
    values: { username: 'ana', password: SECRET },
  });
}

const PROJECT = { id: 'p1', agents: [{ id: 'agent-dev' }] } as unknown as Project;

function deps(audit = vi.fn()) {
  return {
    registry: { on: vi.fn(), off: vi.fn(), sendFlowSecretReply: vi.fn(() => true) },
    getSession: (id: string) =>
      getDb().prepare('SELECT * FROM sessions WHERE id = ?').get(id) as any,
    ownerOf: (id: string) =>
      (
        getDb().prepare('SELECT owner_user_id FROM sessions WHERE id = ?').get(id) as {
          owner_user_id: string | null;
        }
      )?.owner_user_id ?? null,
    projectOf: () => PROJECT,
    // The skill boundary as spawn resolves it: "bank" is enabled and declares two keys.
    readSkills: (o: Parameters<typeof readSkillCredentialsForFlow>[0]) =>
      readSkillCredentialsForFlow({
        ...o,
        declared: () => new Map([['bank', new Set(['BANK_PASSWORD', 'BANK_PIN'])]]),
      }),
    audit,
  };
}

const credential = (sessionId: string, id = 'bank-login'): RunnerFlowSecretFrame => ({
  type: 'flow-secret',
  requestId: 'r1',
  sessionId,
  source: { kind: 'credential-request', credentialRequestId: id },
});

const skill = (sessionId: string, key = 'BANK_PASSWORD', s = 'bank'): RunnerFlowSecretFrame => ({
  type: 'flow-secret',
  requestId: 'r2',
  sessionId,
  source: { kind: 'skill', refs: [{ skill: s, key }] },
});

describe('the Hub hands flow values to the machine a desktop-run session runs on', () => {
  it("releases a credential request's values to the owner's machine, and audits no value", () => {
    const user = owner();
    const id = session(user);
    submit(id);
    const audit = vi.fn();
    const reply = answerFlowSecret(deps(audit), user, MACHINE, credential(id));
    expect(reply).toMatchObject({ ok: true, values: { username: 'ana', password: SECRET } });
    expect(JSON.stringify(audit.mock.calls)).not.toContain(SECRET);
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({ op: 'devtools:flow_secret', ok: true }),
    );
  });

  it.each([
    ['another user', (u: string) => ({ user: owner(), id: session(u) })],
    ['the owner on another machine', (u: string) => ({ user: u, id: session(u, 'desktop', 'b') })],
    ['a session that is not desktop-run', (u: string) => ({ user: u, id: session(u, null) })],
  ])('refuses %s', (_name, make) => {
    const u = owner();
    const { user, id } = make(u);
    submit(id);
    const audit = vi.fn();
    const reply = answerFlowSecret(deps(audit), user, MACHINE, credential(id));
    expect(reply).toMatchObject({ ok: false, code: 'refused' });
    expect(reply.values).toBeUndefined();
    expect(JSON.stringify(reply)).not.toContain(SECRET);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ ok: false }));
  });

  it('refuses a deleted session', () => {
    const user = owner();
    const id = session(user);
    submit(id);
    getDb().prepare("UPDATE sessions SET deleted_at = datetime('now') WHERE id = ?").run(id);
    expect(answerFlowSecret(deps(), user, MACHINE, credential(id))).toMatchObject({
      ok: false,
      code: 'refused',
    });
  });

  it("answers missing for another session's request and for one never submitted", () => {
    const user = owner();
    const mine = session(user);
    const other = session(user);
    submit(other);
    expect(answerFlowSecret(deps(), user, MACHINE, credential(mine))).toMatchObject({
      ok: false,
      code: 'missing',
    });
    expect(answerFlowSecret(deps(), user, MACHINE, credential(mine, 'never'))).toMatchObject({
      ok: false,
      code: 'missing',
    });
  });

  it('answers expired for a request past its time, and erases it', () => {
    const user = owner();
    const id = session(user);
    submit(id);
    getDb()
      .prepare(
        `UPDATE session_credential_requests SET expires_at = '2000-01-01T00:00:00.000Z' WHERE session_id = ?`,
      )
      .run(id);
    const reply = answerFlowSecret(deps(), user, MACHINE, credential(id));
    expect(reply).toMatchObject({ ok: false, code: 'expired' });
    const row = getDb()
      .prepare('SELECT values_enc FROM session_credential_requests WHERE session_id = ?')
      .get(id) as { values_enc: string };
    expect(row.values_enc).toBe('');
  });

  it("releases the owner's declared skill credential and nothing else", () => {
    const user = owner();
    const id = session(user);
    upsertUserSkillCredential({
      userId: user,
      skillId: 'bank',
      keyName: 'BANK_PASSWORD',
      value: SECRET,
      actorUserId: user,
    });
    upsertUserSkillCredential({
      userId: user,
      skillId: 'bank',
      keyName: 'OTHER',
      value: 'not-declared',
      actorUserId: user,
    });
    expect(answerFlowSecret(deps(), user, MACHINE, skill(id))).toEqual({
      type: 'flow-secret-reply',
      requestId: 'r2',
      sessionId: id,
      ok: true,
      values: { 'bank/BANK_PASSWORD': SECRET },
    });
    const undeclared = answerFlowSecret(deps(), user, MACHINE, skill(id, 'OTHER'));
    expect(undeclared).toMatchObject({ ok: false, code: 'undeclared' });
    expect(undeclared.error).toContain('OTHER');
    expect(JSON.stringify(undeclared)).not.toContain('not-declared');
    expect(answerFlowSecret(deps(), user, MACHINE, skill(id, 'BANK_PIN'))).toMatchObject({
      ok: false,
      code: 'not_stored',
      error: expect.stringContaining('bank/BANK_PIN'),
    });
    expect(answerFlowSecret(deps(), user, MACHINE, skill(id, 'K', 'other'))).toMatchObject({
      ok: false,
      code: 'undeclared',
    });
  });

  it("never reads another user's skill credentials, even for their own session id", () => {
    const user = owner();
    const id = session(user);
    upsertUserSkillCredential({
      userId: user,
      skillId: 'bank',
      keyName: 'BANK_PASSWORD',
      value: SECRET,
      actorUserId: user,
    });
    const reply = answerFlowSecret(deps(), owner(), MACHINE, skill(id));
    expect(reply).toMatchObject({ ok: false, code: 'refused' });
    expect(JSON.stringify(reply)).not.toContain(SECRET);
  });

  it('answers on the registry and round-trips the frames through the protocol parser', () => {
    const user = owner();
    const id = session(user);
    submit(id);
    const d = deps();
    const hub = createDesktopFlowSecretsHub(d);
    const onFrame = d.registry.on.mock.calls.find((c: any[]) => c[0] === 'flow-secret')![1];
    const parsed = parseRunnerToHubFrame(encodeFrame(credential(id)));
    expect(parsed.ok).toBe(true);
    onFrame({ userId: user, machineId: MACHINE, frame: (parsed as any).frame });
    const [, , reply] = d.registry.sendFlowSecretReply.mock.calls[0] as unknown as any[];
    const back = parseHubToRunnerFrame(encodeFrame(reply));
    expect(back).toMatchObject({
      ok: true,
      frame: { type: 'flow-secret-reply', values: { password: SECRET } },
    });
    hub.dispose();
    expect(d.registry.off).toHaveBeenCalledWith('flow-secret', onFrame);
  });

  it("reads a credential of a skill a Server Agent session's owner pinned from another project", () => {
    const data = mkdtempSync(path.join(tmpdir(), 'flow-pinned-'));
    const before = path.dirname(path.dirname(resolveProjectSkillsDir({ id: 'x' })));
    setProjectSkillsDataDir(data);
    try {
      // The session's project has no such skill; the owner pinned it from project "other".
      const pinnedRoot = path.join(data, 'project-skills', 'other');
      mkdirSync(path.join(pinnedRoot, 'deploy'), { recursive: true });
      writeFileSync(
        path.join(pinnedRoot, 'deploy', 'SKILL.md'),
        [
          '---',
          'name: deploy',
          'description: Deploy the app',
          'credentials:',
          '  - name: DEPLOY_TOKEN',
          '    label: Deploy token',
          '    type: secret',
          '---',
          'Deploys.',
          '',
        ].join('\n'),
      );
      const project = {
        id: 'p-pinned',
        agents: [{ id: 'agent-dev', allowedSkills: ['github'] }],
      } as unknown as Project;
      const scope = { ids: ['deploy'], pinned: [{ id: 'deploy', root: pinnedRoot }] };
      expect(declaredSkillCredentialKeys({ agentId: 'agent-dev', project }).has('deploy')).toBe(
        false,
      );
      expect([
        ...(declaredSkillCredentialKeys({ agentId: 'agent-dev', project, extraSkills: scope }).get(
          'deploy',
        ) ?? []),
      ]).toEqual(['DEPLOY_TOKEN']);

      const user = owner();
      const id = session(user);
      getDb().prepare("UPDATE sessions SET session_mode = 'hub' WHERE id = ?").run(id);
      upsertUserSkillCredential({
        userId: user,
        skillId: 'deploy',
        keyName: 'DEPLOY_TOKEN',
        value: SECRET,
        actorUserId: user,
      });
      const base = { ...deps(), projectOf: () => project, readSkills: undefined };
      const skillScope = vi.fn(
        (s: { session_mode?: string | null } | null | undefined, _owner?: string | null) =>
          s?.session_mode === 'hub' ? scope : null,
      );
      expect(
        answerFlowSecret(
          { ...base, skillScope },
          user,
          MACHINE,
          skill(id, 'DEPLOY_TOKEN', 'deploy'),
        ),
      ).toMatchObject({ ok: true, values: { 'deploy/DEPLOY_TOKEN': SECRET } });
      expect(skillScope).toHaveBeenCalledWith(expect.objectContaining({ id }), user);
      // Outside a Server Agent session the pinned skill is not the agent's.
      getDb().prepare("UPDATE sessions SET session_mode = 'chat' WHERE id = ?").run(id);
      expect(
        answerFlowSecret(
          { ...base, skillScope },
          user,
          MACHINE,
          skill(id, 'DEPLOY_TOKEN', 'deploy'),
        ),
      ).toMatchObject({ ok: false, code: 'undeclared' });
    } finally {
      setProjectSkillsDataDir(before);
      rmSync(data, { recursive: true, force: true });
    }
  });
});
