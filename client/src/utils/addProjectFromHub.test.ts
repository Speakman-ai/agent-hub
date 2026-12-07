import { describe, expect, it } from 'vitest';
import {
  findSavedSignIn,
  isUsableSignIn,
  markAddedProjects,
  normalizeHubUrl,
} from './addProjectFromHub';
import type { RemoteHubWire } from './api';

function hub(over: Partial<RemoteHubWire> = {}): RemoteHubWire {
  return {
    id: 'h1',
    url: 'https://hub.example.com',
    label: 'hub',
    keyId: null,
    keyPrefix: 'ahub_',
    mintedByUs: false,
    user: { id: 'u1', email: 'dev@example.com', username: null },
    addedAt: '',
    lastVerifiedAt: null,
    status: 'ok',
    statusMessage: null,
    ...over,
  };
}

describe('addProjectFromHub', () => {
  it('normalizes typed Hub URLs', () => {
    expect(normalizeHubUrl('hub.example.com/')).toBe('https://hub.example.com');
    expect(normalizeHubUrl('http://h:8080/prefix/')).toBe('http://h:8080/prefix');
    expect(normalizeHubUrl('ftp://h')).toBeNull();
    expect(normalizeHubUrl('  ')).toBeNull();
  });

  it('finds a saved sign-in for the same server however the URL is typed', () => {
    const saved = hub();
    expect(findSavedSignIn([saved], 'HUB.example.com/')).toBe(saved);
    expect(findSavedSignIn([saved], 'https://other.example.com')).toBeNull();
  });

  it('keeps path case when matching, so /Team and /team are different Hubs', () => {
    const team = hub({ id: 'upper', url: 'https://hub.example.com/Team' });
    expect(findSavedSignIn([team], 'https://hub.example.com/team')).toBeNull();
    expect(findSavedSignIn([team], 'https://HUB.example.com/Team/')).toBe(team);
    const marked = markAddedProjects(
      [{ id: 'acme', name: 'Acme' }],
      [{ id: 'acme', remoteLink: { hubUrl: 'https://hub.example.com/Team', projectId: 'acme' } }],
      { id: 'other', url: 'https://hub.example.com/team' },
    );
    expect(marked[0].localProjectId).toBeNull();
  });

  it('treats a signed-out sign-in as not usable', () => {
    expect(isUsableSignIn(hub())).toBe(true);
    expect(isUsableSignIn(hub({ status: 'unreachable' }))).toBe(true);
    expect(isUsableSignIn(hub({ status: 'signed_out' }))).toBe(false);
    expect(isUsableSignIn(null)).toBe(false);
  });

  it('marks Hub projects already added from the same Hub only', () => {
    const marked = markAddedProjects(
      [
        { id: 'acme', name: 'Acme' },
        { id: 'beta', name: 'Beta' },
      ],
      [
        {
          id: 'acme',
          remoteLink: { hubId: 'h1', hubUrl: 'https://hub.example.com', projectId: 'acme' },
        },
        {
          id: 'beta-other',
          remoteLink: { hubId: 'h2', hubUrl: 'https://other.example.com', projectId: 'beta' },
        },
        { id: 'local-only' },
      ],
      hub(),
    );
    expect(marked).toEqual([
      { id: 'acme', name: 'Acme', localProjectId: 'acme' },
      { id: 'beta', name: 'Beta', localProjectId: null },
    ]);
  });
});
