import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../utils/api';
import {
  LegacyCodeModePage,
  legacyCodeModePath,
  readLegacyCodeModeTarget,
} from './LegacyCodeModePage';

vi.mock('../../utils/api', () => ({ api: { getSession: vi.fn() } }));
const original = window.electronAPI;
const bridge = { openFile: vi.fn(), onInsertIntoComposer: vi.fn() };
beforeEach(() => {
  vi.clearAllMocks();
  window.electronAPI = { isElectron: true, codeMode: bridge };
  window.history.replaceState(null, '', '/hub/panel/project/session/target');
  vi.mocked(api.getSession).mockResolvedValue({
    id: 'target',
    agent_id: 'actual-agent',
    project_id: 'project',
    linked_epic_id: 'epic-1',
  } as any);
});
afterEach(() => {
  cleanup();
  window.electronAPI = original;
  window.history.replaceState(null, '', '/');
});

describe('old desktop page compatibility', () => {
  it('requires the session-bound old preload, never just the URL', () => {
    expect(readLegacyCodeModeTarget()).toMatchObject({
      sessionId: 'target',
      projectId: 'project',
      api: bridge,
    });
    window.electronAPI = undefined;
    expect(readLegacyCodeModeTarget()).toBeNull();
    window.electronAPI = { isElectron: true };
    expect(readLegacyCodeModeTarget()).toBeNull();
    window.electronAPI = { isElectron: true, codeMode: bridge, codeView: {} as any };
    expect(readLegacyCodeModeTarget()).toBeNull();
  });
  it.each([
    '/panel/p/session/%ZZ',
    '/panel/p/session/%2Fother',
    '/panel/p/session/',
    '/panel/p/session/s/unknown',
    '/#/chat',
  ])('ignores invalid or unrelated URLs: %s', (url) => {
    window.history.replaceState(null, '', url);
    expect(readLegacyCodeModeTarget()).toBeNull();
  });
  it.each([
    ['', 'chat'],
    ['/board?card=card-1', 'kanban:project'],
    ['/wiki', 'wiki'],
    ['/epic', 'epic:project:epic-1'],
    ['/epic?epic=epic-2', 'epic:project:epic-2'],
  ])('resolves %s to the normal view and authoritative session owner', async (suffix, view) => {
    window.history.replaceState(null, '', `/hub/panel/project/session/target${suffix}`);
    const target = readLegacyCodeModeTarget()!;
    const child = vi.fn((context) => <div>{context.navigation.view}</div>);
    render(<LegacyCodeModePage target={target}>{child}</LegacyCodeModePage>);
    await screen.findByText(view);
    expect(child.mock.lastCall?.[0].navigation).toMatchObject({
      view,
      sessionId: 'target',
      agentId: 'actual-agent',
      projectId: 'project',
    });
    if (target.tab === 'board') expect(child.mock.lastCall?.[0].navigation.cardId).toBe('card-1');
    expect(legacyCodeModePath(target, 'chat')).toBe('/hub/panel/project/session/target');
    expect(legacyCodeModePath(target, 'wiki')).toBe('/hub/panel/project/session/target/wiki');
  });
  it('keeps Finalize log requests from the old editor', () => {
    window.history.replaceState(null, '', '/panel/project/session/target?log=run-1:2&logName=Lint');
    expect(readLegacyCodeModeTarget()?.log).toEqual({ runId: 'run-1', stepIndex: 2, name: 'Lint' });
  });
  it('waits for lookup and shows a retryable error instead of a different session', async () => {
    let reject!: (reason: Error) => void;
    vi.mocked(api.getSession).mockReturnValueOnce(
      new Promise((_resolve, rej) => {
        reject = rej;
      }),
    );
    const child = vi.fn(() => <div>session loaded</div>);
    render(<LegacyCodeModePage target={readLegacyCodeModeTarget()!}>{child}</LegacyCodeModePage>);
    expect(child).not.toHaveBeenCalled();
    await act(async () => reject(new Error('Session not accessible')));
    expect(screen.getByRole('alert')).toHaveTextContent('Session not accessible');
    expect(child).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByText('session loaded');
  });
  it('does not open a session from a different project', async () => {
    vi.mocked(api.getSession).mockResolvedValue({
      id: 'target',
      agent_id: 'a',
      project_id: 'other',
    } as any);
    const child = vi.fn(() => null);
    render(<LegacyCodeModePage target={readLegacyCodeModeTarget()!}>{child}</LegacyCodeModePage>);
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('could not be resolved'),
    );
    expect(child).not.toHaveBeenCalled();
  });
});
