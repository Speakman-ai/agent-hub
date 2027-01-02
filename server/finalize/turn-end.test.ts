import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  __testFinalizeTurnEndListenerCount,
  __testResetFinalizeTurnEndListeners,
  finalizeTurnEndSubscriber,
  holdFinalizeTurnWaits,
  notifyFinalizeSessionTurnEnd,
  notifyFinalizeSessionSpawnFailed,
  shouldNotifyFinalizeOfTermination,
  subscribeAllTurnEnds,
} from './turn-end.js';

describe('finalize turn-end bus', () => {
  afterEach(() => {
    __testResetFinalizeTurnEndListeners();
  });

  it('notifies subscribers when a session turn ends', () => {
    const onEnd = vi.fn();
    finalizeTurnEndSubscriber.subscribe('sess-1', onEnd);
    expect(__testFinalizeTurnEndListenerCount('sess-1')).toBe(1);

    notifyFinalizeSessionTurnEnd('sess-1');
    expect(onEnd).toHaveBeenCalledOnce();
    expect(onEnd).toHaveBeenCalledWith('turn_ended');

    notifyFinalizeSessionTurnEnd('other');
    expect(onEnd).toHaveBeenCalledOnce();
  });

  it('notifies subscribers when agent spawn fails', () => {
    const onEnd = vi.fn();
    finalizeTurnEndSubscriber.subscribe('sess-1', onEnd);
    notifyFinalizeSessionSpawnFailed('sess-1');
    expect(onEnd).toHaveBeenCalledOnce();
    expect(onEnd).toHaveBeenCalledWith('spawn_failed');
  });

  it('unsubscribes cleanly', () => {
    const onEnd = vi.fn();
    const unsub = finalizeTurnEndSubscriber.subscribe('sess-1', onEnd);
    unsub();
    notifyFinalizeSessionTurnEnd('sess-1');
    expect(onEnd).not.toHaveBeenCalled();
    expect(__testFinalizeTurnEndListenerCount('sess-1')).toBe(0);
  });

  it('notifies global subscribers for any session', () => {
    const onAll = vi.fn();
    const unsub = subscribeAllTurnEnds(onAll);
    notifyFinalizeSessionTurnEnd('sess-a');
    notifyFinalizeSessionSpawnFailed('sess-b');
    expect(onAll).toHaveBeenCalledTimes(2);
    expect(onAll).toHaveBeenNthCalledWith(1, 'sess-a', 'turn_ended');
    expect(onAll).toHaveBeenNthCalledWith(2, 'sess-b', 'spawn_failed');
    unsub();
    notifyFinalizeSessionTurnEnd('sess-a');
    expect(onAll).toHaveBeenCalledTimes(2);
  });
});

describe('finalize turn-end bus: termination detail', () => {
  afterEach(() => {
    __testResetFinalizeTurnEndListeners();
  });

  it('forwards the termination reason to per-session subscribers', () => {
    const onEnd = vi.fn();
    finalizeTurnEndSubscriber.subscribe('sess-1', onEnd);
    notifyFinalizeSessionSpawnFailed('sess-1', { terminationReason: 'chat_wall_timeout' });
    expect(onEnd).toHaveBeenCalledWith('spawn_failed', { terminationReason: 'chat_wall_timeout' });
  });

  it('leaves the Finalize wait open on a server-shutdown kill so boot recovery re-runs it', () => {
    expect(shouldNotifyFinalizeOfTermination('server_shutdown')).toBe(false);
    expect(shouldNotifyFinalizeOfTermination('user_cancel')).toBe(true);
    expect(shouldNotifyFinalizeOfTermination('chat_wall_timeout')).toBe(true);
  });
});

describe('a turn that replied and then failed', () => {
  afterEach(() => {
    __testResetFinalizeTurnEndListeners();
  });

  const engineError = { text: 'out of quota', engine: 'claude-code', outOfService: true };

  it('ends its own waits, and not one that was opened for the next turn', () => {
    const mine = vi.fn();
    const next = vi.fn();
    const all = vi.fn();
    finalizeTurnEndSubscriber.subscribe('sess-1', mine);
    subscribeAllTurnEnds(all);
    const fail = holdFinalizeTurnWaits('sess-1');
    finalizeTurnEndSubscriber.subscribe('sess-1', next);
    expect(mine).not.toHaveBeenCalled();

    fail({ engineError });
    expect(mine).toHaveBeenCalledExactlyOnceWith('spawn_failed', { engineError });
    expect(next).not.toHaveBeenCalled();
    expect(all).toHaveBeenCalledExactlyOnceWith('sess-1', 'spawn_failed', { engineError });
  });

  it('leaves a wait alone that has settled since', () => {
    const mine = vi.fn();
    const unsubscribe = finalizeTurnEndSubscriber.subscribe('sess-1', mine);
    const fail = holdFinalizeTurnWaits('sess-1');
    unsubscribe();
    fail();
    expect(mine).not.toHaveBeenCalled();
  });
});
