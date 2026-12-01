import {
  applyNeedsInputEvent,
  applyNeedsInputSnapshot,
  reseedNeedsInputFromSessions,
} from '@shared/utils/sessionState';
import { describe, it, expect } from 'vitest';
import { deriveSessionState } from './deriveSessionState';

describe('deriveSessionState', () => {
  it('shows needs_input over an active task while a turn waits on an approval or sign-in', () => {
    expect(
      deriveSessionState(
        { id: 's1' },
        {
          activeTaskSessionIds: { s1: true },
          needsInputBySession: { s1: { kind: 'approval', at: 1 } },
        },
      ),
    ).toBe('needs_input');
  });

  it('seeds needs_input from the payload and lets a live null clear it', () => {
    const session = { id: 's1', needs_input: 'credential', state: 'needs_input' };
    expect(deriveSessionState(session)).toBe('needs_input');
    expect(
      deriveSessionState(session, { needsInputBySession: { s1: { kind: null, at: 1 } } }),
    ).toBe('waiting_for_user_input');
  });

  it('treats a disputed Finalize run as needs_input until the human starts a turn', () => {
    expect(deriveSessionState({ id: 's1' }, { finalizeStatusBySession: { s1: 'disputed' } })).toBe(
      'needs_input',
    );
    expect(
      deriveSessionState(
        { id: 's1' },
        { finalizeStatusBySession: { s1: 'disputed' }, activeTaskSessionIds: { s1: true } },
      ),
    ).toBe('working');
  });

  it('shows waiting_on_background from the live shell map, and drops a stale seed', () => {
    const shells = { s1: [{ id: 'sh1', status: 'running' }] };
    expect(deriveSessionState({ id: 's1' }, { backgroundShellsBySession: shells })).toBe(
      'waiting_on_background',
    );
    expect(
      deriveSessionState(
        { id: 's1' },
        { backgroundShellsBySession: shells, activeTaskSessionIds: { s1: true } },
      ),
    ).toBe('working');
    const seeded = { id: 's1', state: 'waiting_on_background' };
    expect(deriveSessionState(seeded)).toBe('waiting_on_background');
    expect(deriveSessionState(seeded, { backgroundShellsBySession: {} })).toBe(
      'waiting_for_user_input',
    );
  });

  it('keeps the epic_complete seed for an idle epic manager and lets a live turn win', () => {
    const session = { id: 'm1', state: 'epic_complete' };
    expect(deriveSessionState(session)).toBe('epic_complete');
    expect(deriveSessionState(session, { activeTaskSessionIds: { m1: true } })).toBe('working');
  });

  it('defaults to waiting for an idle session with no signals', () => {
    expect(deriveSessionState({ id: 's1' })).toBe('waiting_for_user_input');
  });

  it('returns working when the session has an active task', () => {
    expect(deriveSessionState({ id: 's1' }, { activeTaskSessionIds: { s1: true } })).toBe(
      'working',
    );
  });

  it('prefers a live finalize status over the payload seed', () => {
    expect(
      deriveSessionState(
        { id: 's1', finalize_status: 'reviewing' },
        { finalizeStatusBySession: { s1: 'pushed' } },
      ),
    ).toBe('pushed');
  });

  it('uses the payload finalize_status when no live signal is present', () => {
    expect(deriveSessionState({ id: 's1', finalize_status: 'running' })).toBe('running_tests');
  });

  it('maps ready_to_push to pending_push', () => {
    expect(
      deriveSessionState({ id: 's1' }, { finalizeStatusBySession: { s1: 'ready_to_push' } }),
    ).toBe('pending_push');
  });

  it('treats a merged seed as merged (no live client signal exists)', () => {
    expect(deriveSessionState({ id: 's1', state: 'merged' })).toBe('merged');
  });

  it('keeps an advanced settled server state when no live signal contradicts it', () => {
    // server resolved `pushed`, but the client has no finalize_status / live map yet
    expect(deriveSessionState({ id: 's1', state: 'pushed' })).toBe('pushed');
  });

  // Reported: the top bar showed "Pending push" beside a "#772 · Merged" PR
  // pill because the session re-finalized after its PR merged and the newest
  // run parks at ready_to_push (its validated head is already pushed).
  it('keeps a merged session merged when a later finalize run parks at ready_to_push', () => {
    expect(
      deriveSessionState(
        { id: 's1', state: 'merged', finalize_status: 'ready_to_push' },
        { finalizeStatusBySession: { s1: 'ready_to_push' } },
      ),
    ).toBe('merged');
  });

  it('lets an active task override a stale settled seed', () => {
    expect(
      deriveSessionState({ id: 's1', state: 'pushed' }, { activeTaskSessionIds: { s1: true } }),
    ).toBe('working');
  });

  it('is robust to a null session', () => {
    expect(deriveSessionState(null)).toBe('waiting_for_user_input');
  });

  it('reflects a request raised while disconnected once the payload or snapshot arrives', () => {
    // Live clear recorded before the drop; the refreshed payload reports a question.
    const stale = { s1: { kind: null, at: 1 } };
    const session = {
      id: 's1',
      needs_input: 'question',
      needs_input_at: 50,
      state: 'needs_input',
    };
    // The payload (t=50) is newer than the stale clear (t=1), so it wins even
    // before the map is reseeded.
    expect(deriveSessionState(session, { needsInputBySession: stale })).toBe('needs_input');
    expect(
      deriveSessionState(session, {
        needsInputBySession: reseedNeedsInputFromSessions(stale, [session]),
      }),
    ).toBe('needs_input');
    expect(
      deriveSessionState(
        { id: 's1' },
        {
          needsInputBySession: applyNeedsInputSnapshot([
            { sessionId: 's1', needsInput: 'approval' },
          ]),
        },
      ),
    ).toBe('needs_input');
  });

  it('drops a request resolved while disconnected', () => {
    const stale = { s1: { kind: 'approval', at: 1 } };
    const session = {
      id: 's1',
      needs_input: null,
      needs_input_at: 50,
      state: 'waiting_for_user_input',
    };
    expect(
      deriveSessionState(session, {
        needsInputBySession: reseedNeedsInputFromSessions(stale, [session]),
      }),
    ).toBe('waiting_for_user_input');
  });

  it('keeps a clear that arrived while a session fetch was in flight', () => {
    // Fetch computed at t=100 with an approval pending; the null event (t=105)
    // lands before the response.
    const live = applyNeedsInputEvent({}, { sessionId: 's1', needsInput: null, at: 105 });
    const session = {
      id: 's1',
      needs_input: 'approval',
      needs_input_at: 100,
      state: 'needs_input',
    };
    expect(
      deriveSessionState(session, {
        needsInputBySession: reseedNeedsInputFromSessions(live, [session]),
      }),
    ).toBe('waiting_for_user_input');
  });
});

describe('deriveSessionState with a session poller', () => {
  it('shows polling when the session carries an active poller and nothing else runs', () => {
    expect(deriveSessionState({ id: 's1', has_active_poller: true })).toBe('polling');
  });

  it('a running check-in turn shows working', () => {
    expect(
      deriveSessionState(
        { id: 's1', has_active_poller: true, state: 'polling' },
        { activeTaskSessionIds: { s1: true } },
      ),
    ).toBe('working');
  });

  it('needs_input still wins over a poller', () => {
    expect(
      deriveSessionState(
        { id: 's1', has_active_poller: true },
        { needsInputBySession: { s1: { kind: 'question', at: 1 } } },
      ),
    ).toBe('needs_input');
  });

  it('falls back to the polling seed when the payload has no poller field', () => {
    expect(deriveSessionState({ id: 's1', state: 'polling' })).toBe('polling');
  });

  it('a stopped poller does not revive a stale polling seed', () => {
    expect(deriveSessionState({ id: 's1', has_active_poller: false, state: 'polling' })).toBe(
      'waiting_for_user_input',
    );
  });
});

describe('deriveSessionState with running workers', () => {
  it('shows working while a worker the session started has a live turn', () => {
    expect(deriveSessionState({ id: 'p1', has_running_workers: true })).toBe('working');
  });

  it('drops back to waiting once the push clears the flag', () => {
    expect(
      deriveSessionState({ id: 'p1', has_running_workers: false, state: 'waiting_for_user_input' }),
    ).toBe('waiting_for_user_input');
  });
});
