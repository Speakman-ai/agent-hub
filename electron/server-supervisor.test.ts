import { EventEmitter } from 'events';
import {
  HEALTHY_UPTIME_MS,
  MAX_QUICK_RESTARTS,
  RESTART_BACKOFF_MS,
  createServerSupervisor,
  createStartupLineReader,
  describeServerExit,
  localServerBannerText,
  watchServerProcess,
  parseServerListenPort,
  type ServerState,
} from './server-supervisor.js';

describe('parseServerListenPort', () => {
  it('reads the port from the startup line', () => {
    expect(
      parseServerListenPort('Agent Hub server running on http://localhost:3052 (bind 0.0.0.0)\n'),
    ).toBe(3052);
  });

  it('finds the line inside a larger chunk', () => {
    expect(
      parseServerListenPort('noise\nAgent Hub server running on http://127.0.0.1:4100 (bind x)\n'),
    ).toBe(4100);
  });

  it('returns null for unrelated output', () => {
    expect(parseServerListenPort('listening for websocket upgrades')).toBeNull();
    expect(parseServerListenPort('Agent Hub server running on http://localhost:0')).toBeNull();
  });
});

describe('describeServerExit', () => {
  it('names the signal when there is one', () => {
    expect(describeServerExit(null, 'SIGKILL')).toBe('killed by signal SIGKILL');
  });
  it('reports the exit code', () => {
    expect(describeServerExit(1, null)).toBe('exited with code 1');
    expect(describeServerExit(0, null)).toBe('exited with code 0');
  });
  it('says so when neither is reported', () => {
    expect(describeServerExit(null, null)).toMatch(/no code or signal/);
  });
});

function harness() {
  let clock = 0;
  const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const states: ServerState[] = [];
  const start = vi.fn();
  const sup = createServerSupervisor({
    defaultPort: 3051,
    start,
    now: () => clock,
    setTimer: (fn, ms) => {
      const t = { fn, ms, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimer: (h) => {
      (h as { cleared: boolean }).cleared = true;
    },
    onStateChange: (s) => states.push(s),
  });
  const fire = () => {
    const t = timers.shift();
    if (t && !t.cleared) t.fn();
  };
  return {
    sup,
    start,
    timers,
    states,
    fire,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe('createServerSupervisor', () => {
  it('uses the default port until the server reports the one it bound', () => {
    const h = harness();
    h.sup.launch();
    expect(h.sup.port()).toBe(3051);
    h.sup.markReady(3052);
    expect(h.sup.port()).toBe(3052);
    expect(h.sup.state()).toBe('running');
  });

  it('restarts after the server dies post-boot', () => {
    const h = harness();
    h.sup.launch();
    h.sup.markReady(3051);
    h.advance(3 * 60_000);

    const decision = h.sup.handleExit();
    expect(decision).toEqual({ action: 'restart', delayMs: RESTART_BACKOFF_MS[0], attempt: 1 });
    expect(h.sup.state()).toBe('restarting');

    h.fire();
    expect(h.start).toHaveBeenCalledTimes(2);
    h.sup.markReady(3051);
    expect(h.sup.state()).toBe('running');
  });

  it('backs off on quick repeated crashes and resets after a healthy run', () => {
    const h = harness();
    h.sup.launch();
    const delays: number[] = [];
    for (let i = 0; i < 3; i++) {
      h.advance(500);
      const d = h.sup.handleExit();
      if (d.action === 'restart') delays.push(d.delayMs);
      h.fire();
    }
    expect(delays).toEqual(RESTART_BACKOFF_MS.slice(0, 3));

    h.sup.markReady(3051);
    h.advance(HEALTHY_UPTIME_MS);
    expect(h.sup.handleExit()).toMatchObject({ delayMs: RESTART_BACKOFF_MS[0], attempt: 1 });
  });

  it('gives up after too many quick crashes', () => {
    const h = harness();
    h.sup.launch();
    for (let i = 0; i < MAX_QUICK_RESTARTS; i++) {
      h.advance(100);
      expect(h.sup.handleExit().action).toBe('restart');
      h.fire();
    }
    h.advance(100);
    expect(h.sup.handleExit()).toEqual({ action: 'give-up', attempts: MAX_QUICK_RESTARTS });
    expect(h.sup.state()).toBe('failed');
    expect(h.timers).toHaveLength(0);
  });

  it('never restarts once the app is quitting', () => {
    const h = harness();
    h.sup.launch();
    h.sup.markReady(3051);
    h.sup.stop();
    expect(h.sup.handleExit()).toEqual({ action: 'none' });
    expect(h.sup.state()).toBe('stopped');
    expect(h.timers).toHaveLength(0);
    expect(h.start).toHaveBeenCalledTimes(1);
  });

  it('cancels a pending restart when the app quits mid-backoff', () => {
    const h = harness();
    h.sup.launch();
    h.sup.handleExit();
    h.sup.stop();
    h.fire();
    expect(h.start).toHaveBeenCalledTimes(1);
  });
});

describe('createStartupLineReader', () => {
  const LINE = 'Agent Hub server running on http://localhost:3052 (bind 0.0.0.0)\n';

  it('waits for the whole line when a chunk splits inside the port', () => {
    const read = createStartupLineReader();
    expect(read('Agent Hub server running on http://localhost:30')).toBeNull();
    expect(read('52 (bind 0.0.0.0)')).toBeNull();
    expect(read('\n')).toBe(3052);
  });

  it('waits when a chunk ends right before the port', () => {
    const read = createStartupLineReader();
    expect(read('Agent Hub server running on http://localhost:')).toBeNull();
    expect(read('3052 (bind 0.0.0.0)\n')).toBe(3052);
  });

  it('ignores earlier unrelated "listening" output', () => {
    const read = createStartupLineReader();
    expect(read('[ws] listening for upgrades\nslack listening\n')).toBeNull();
    expect(read(LINE)).toBe(3052);
  });

  it('latches once', () => {
    const read = createStartupLineReader();
    expect(read(LINE)).toBe(3052);
    expect(read(LINE.replace('3052', '4000'))).toBeNull();
  });
});

class FakeProc extends EventEmitter {
  stdout = new EventEmitter();
  constructor(public pid: number | undefined) {
    super();
  }
}

describe('watchServerProcess', () => {
  function watch(pid: number | undefined) {
    const proc = new FakeProc(pid);
    const hooks = { onReady: vi.fn(), onGone: vi.fn(), onError: vi.fn() };
    watchServerProcess(proc, hooks);
    return { proc, hooks };
  }

  it('treats a spawn error with no exit as gone', () => {
    const { proc, hooks } = watch(undefined);
    proc.emit('error', new Error('spawn node ENOENT'));
    expect(hooks.onGone).toHaveBeenCalledWith('failed to start: spawn node ENOENT');
  });

  it('reports gone once when a spawn error is followed by exit', () => {
    const { proc, hooks } = watch(undefined);
    proc.emit('error', new Error('boom'));
    proc.emit('exit', null, null);
    expect(hooks.onGone).toHaveBeenCalledTimes(1);
  });

  it('does not treat an error on a live process as gone', () => {
    const { proc, hooks } = watch(1234);
    proc.emit('error', new Error('channel closed'));
    expect(hooks.onError).toHaveBeenCalled();
    expect(hooks.onGone).not.toHaveBeenCalled();
    proc.emit('exit', null, 'SIGTERM');
    expect(hooks.onGone).toHaveBeenCalledWith('killed by signal SIGTERM');
  });

  it('ignores a startup line that flushes after exit', () => {
    const { proc, hooks } = watch(1234);
    proc.emit('exit', 1, null);
    proc.stdout.emit(
      'data',
      Buffer.from('Agent Hub server running on http://localhost:3051 (bind x)\n'),
    );
    expect(hooks.onGone).toHaveBeenCalledTimes(1);
    expect(hooks.onReady).not.toHaveBeenCalled();
  });

  it('reports ready from split stdout chunks', () => {
    const { proc, hooks } = watch(1234);
    proc.stdout.emit(
      'data',
      Buffer.from('listening\nAgent Hub server running on http://localhost:30'),
    );
    proc.stdout.emit('data', Buffer.from('52 (bind x)\n'));
    expect(hooks.onReady).toHaveBeenCalledTimes(1);
    expect(hooks.onReady).toHaveBeenCalledWith(3052);
  });
});

describe('createServerSupervisor with a failing spawn', () => {
  it('schedules a restart when start fails synchronously', () => {
    const timers: Array<() => void> = [];
    let calls = 0;
    const sup = createServerSupervisor({
      defaultPort: 3051,
      now: () => 0,
      setTimer: (fn) => timers.push(fn),
      clearTimer: () => {},
      start: () => {
        calls += 1;
        if (calls === 1) sup.handleExit();
      },
    });
    sup.launch();
    expect(sup.state()).toBe('restarting');
    timers.shift()?.();
    expect(calls).toBe(2);
  });
});

describe('localServerBannerText', () => {
  it('shows a message while the server is down and clears it once running', () => {
    expect(localServerBannerText('starting')).toMatch(/starting/);
    expect(localServerBannerText('restarting')).toMatch(/restarting/);
    expect(localServerBannerText('failed')).toMatch(/Quit and reopen/);
    expect(localServerBannerText('running')).toBeNull();
    expect(localServerBannerText('stopped')).toBeNull();
  });
});
