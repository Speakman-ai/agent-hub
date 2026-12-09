import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  holdQueueWhileMachineBusy,
  isQueueHeldForBusyMachine,
  machineBusyQueuedNote,
  releaseBusyMachineHold,
} from './queued-messages.js';

afterEach(() => {
  releaseBusyMachineHold('s1');
  vi.useRealTimers();
});

describe('busy-machine queue hold', () => {
  it('holds the queue, then drains it once the retry delay passes', () => {
    vi.useFakeTimers();
    const drain = vi.fn();
    holdQueueWhileMachineBusy('s1', drain, 20_000);
    expect(isQueueHeldForBusyMachine('s1')).toBe(true);
    vi.advanceTimersByTime(19_999);
    expect(drain).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(drain).toHaveBeenCalledWith('s1');
    expect(isQueueHeldForBusyMachine('s1')).toBe(false);
  });

  it('a second refusal pushes the retry out and drains once', () => {
    vi.useFakeTimers();
    const drain = vi.fn();
    holdQueueWhileMachineBusy('s1', drain, 20_000);
    vi.advanceTimersByTime(15_000);
    holdQueueWhileMachineBusy('s1', drain, 20_000);
    vi.advanceTimersByTime(15_000);
    expect(drain).not.toHaveBeenCalled();
    vi.advanceTimersByTime(5_000);
    expect(drain).toHaveBeenCalledTimes(1);
  });

  it('a Stop or cleared queue releases the hold without draining', () => {
    vi.useFakeTimers();
    const drain = vi.fn();
    holdQueueWhileMachineBusy('s1', drain, 20_000);
    releaseBusyMachineHold('s1');
    expect(isQueueHeldForBusyMachine('s1')).toBe(false);
    vi.advanceTimersByTime(30_000);
    expect(drain).not.toHaveBeenCalled();
  });

  it('tells the person the message is queued, for how long the machine has been busy', () => {
    expect(
      machineBusyQueuedNote(
        'Alice Mac',
        'A turn is already running for this session on this computer (running for 12 min).',
      ),
    ).toBe(
      'Alice Mac is still running a turn for this session. It has been running for 12 min. ' +
        'Your message is queued and will send when that turn finishes. ' +
        'Cancel it from the queue, or stop the run in the Agent Hub desktop app on Alice Mac.',
    );
  });
});
