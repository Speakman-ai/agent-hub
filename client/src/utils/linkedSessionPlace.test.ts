import { describe, expect, it } from 'vitest';
import {
  localFolderRetry,
  localSessionNeedsFolder,
  resolveNewSessionTarget,
} from './linkedSessionPlace';

const agents = [
  { id: 'hub~0123456789ab~dev' },
  { id: 'hub~0123456789ab~qa' },
  { id: 'dev', local: true },
];
const hubDev = 'hub~0123456789ab~dev';

describe('resolveNewSessionTarget', () => {
  it('leaves unlinked projects alone', () => {
    expect(
      resolveNewSessionTarget({
        agentId: 'dev',
        agents: [],
        linkedDesktop: false,
        hubStatus: 'offline',
      }),
    ).toEqual({ agentId: 'dev', place: null, blocked: null });
  });

  it('starts on the Hub while it answers', () => {
    expect(
      resolveNewSessionTarget({ agentId: hubDev, agents, linkedDesktop: true, hubStatus: 'ok' }),
    ).toEqual({ agentId: hubDev, place: 'hub', blocked: null });
  });

  it('starts on the matching local agent while the Hub is offline or signed out', () => {
    for (const hubStatus of ['offline', 'signed_out'] as const) {
      expect(
        resolveNewSessionTarget({ agentId: hubDev, agents, linkedDesktop: true, hubStatus }),
      ).toEqual({ agentId: 'dev', place: 'local', blocked: null });
    }
  });

  it('refuses a Hub session while offline with the offline message', () => {
    const offline = {
      agents,
      linkedDesktop: true,
      hubStatus: 'offline' as const,
      hub: 'hub.example.com',
    };
    const expected = 'hub.example.com is unreachable. This project is offline until it answers.';
    expect(resolveNewSessionTarget({ ...offline, agentId: hubDev, place: 'hub' }).blocked).toBe(
      expected,
    );
    // No local counterpart: nowhere else to go.
    expect(resolveNewSessionTarget({ ...offline, agentId: 'hub~0123456789ab~qa' }).blocked).toBe(
      expected,
    );
  });

  it('moves back to the Hub once it answers while the local agent is active', () => {
    const base = { agentId: 'dev', agents, linkedDesktop: true };
    expect(resolveNewSessionTarget({ ...base, hubStatus: 'offline' })).toEqual({
      agentId: 'dev',
      place: 'local',
      blocked: null,
    });
    expect(resolveNewSessionTarget({ ...base, hubStatus: 'ok' })).toEqual({
      agentId: hubDev,
      place: 'hub',
      blocked: null,
    });
  });

  it('keeps a local agent local when Local is asked for or it has no Hub agent', () => {
    expect(
      resolveNewSessionTarget({
        agentId: 'dev',
        agents,
        linkedDesktop: true,
        hubStatus: 'ok',
        place: 'local',
      }),
    ).toEqual({ agentId: 'dev', place: 'local', blocked: null });
    expect(
      resolveNewSessionTarget({
        agentId: 'scratch',
        agents: [...agents, { id: 'scratch', local: true }],
        linkedDesktop: true,
        hubStatus: 'ok',
      }),
    ).toEqual({ agentId: 'scratch', place: 'local', blocked: null });
  });

  it('routes between a Hub dev agent and a local dev agent of a different id', () => {
    const mismatched = [
      { id: 'hub~0123456789ab~acme-app-dev', role: 'dev' },
      { id: 'hub~0123456789ab~acme-old-dev', role: 'dev', active: false },
      { id: 'acmeapp-dev', local: true, role: 'dev' },
    ];
    const hubId = mismatched[0].id;
    expect(
      resolveNewSessionTarget({
        agentId: hubId,
        agents: mismatched,
        linkedDesktop: true,
        hubStatus: 'offline',
      }),
    ).toEqual({ agentId: 'acmeapp-dev', place: 'local', blocked: null });
    expect(
      resolveNewSessionTarget({
        agentId: 'acmeapp-dev',
        agents: mismatched,
        linkedDesktop: true,
        hubStatus: 'ok',
      }),
    ).toEqual({ agentId: hubId, place: 'hub', blocked: null });
  });
});

describe('localSessionNeedsFolder', () => {
  it('is true for a project with no folder', () => {
    expect(localSessionNeedsFolder({ cwd: '' })).toBe(true);
    expect(localSessionNeedsFolder({ cwd: '  ' })).toBe(true);
    expect(localSessionNeedsFolder({})).toBe(true);
  });
  it('is false once a folder is linked', () => {
    expect(localSessionNeedsFolder({ cwd: '/code/acme' })).toBe(false);
  });
  it('is false for workflow projects, which have no code folder', () => {
    expect(localSessionNeedsFolder({ cwd: '', mode: 'workflow' })).toBe(false);
  });
});

describe('localFolderRetry', () => {
  it('keeps a Local session Local when the Hub comes back while the folder prompt is open', () => {
    // New session with no place named while the Hub is offline goes Local.
    const first = resolveNewSessionTarget({
      agentId: hubDev,
      agents,
      linkedDesktop: true,
      hubStatus: 'offline',
    });
    expect(first).toMatchObject({ agentId: 'dev', place: 'local' });
    const retry = localFolderRetry(first, { openInChat: true });
    expect(retry).toEqual({
      agentId: 'dev',
      opts: { openInChat: true, place: 'local', folderLinked: true },
    });
    // The Hub is back by the time the folder is linked: the retry stays Local.
    expect(
      resolveNewSessionTarget({
        agentId: retry.agentId,
        agents,
        linkedDesktop: true,
        hubStatus: 'ok',
        place: retry.opts.place,
      }),
    ).toEqual({ agentId: 'dev', place: 'local', blocked: null });
  });
});
