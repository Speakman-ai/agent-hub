import { describe, expect, it, vi } from 'vitest';
import { keyDefinition } from './devtoolsControl.js';
import {
  ControlError,
  chordEvents,
  closedShadowRisk,
  inputTarget,
  clickEvents,
  createCdpInput,
  humanBusyMessage,
  targetError,
  targetReady,
  waitForHumanIdle,
} from './devtoolsControlCdp.js';

function clock(start = 10_000) {
  let t = start;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
    },
  };
}

describe('waitForHumanIdle', () => {
  it('returns at once when the person has been idle long enough', async () => {
    const c = clock();
    await waitForHumanIdle({
      lastInput: () => 0,
      ...c,
      idleMs: 1500,
      deadline: c.now() + 3000,
      where: 'in their Chrome',
    });
    expect(c.now()).toBe(10_000);
  });

  it('waits out recent input, then goes on', async () => {
    const c = clock();
    const last = c.now() - 1000;
    await waitForHumanIdle({
      lastInput: () => last,
      ...c,
      idleMs: 1500,
      deadline: c.now() + 3000,
      where: 'in their Chrome',
    });
    expect(c.now() - last).toBeGreaterThanOrEqual(1500);
  });

  it('refuses as busy when the person keeps going past the deadline', async () => {
    const c = clock();
    const p = waitForHumanIdle({
      lastInput: () => c.now(),
      ...c,
      idleMs: 1500,
      deadline: c.now() + 3000,
      where: 'in their Chrome',
    });
    await expect(p).rejects.toBeInstanceOf(ControlError);
    await expect(p).rejects.toMatchObject({
      code: 'busy',
      message: humanBusyMessage('in their Chrome'),
    });
  });
});

describe('protocol input', () => {
  it('sends a double click as move, then press and release twice', () => {
    const events = clickEvents(5, 6, { button: 'left', clickCount: 2, modifiers: ['Shift'] });
    expect(events.map((e) => `${e.type}:${e.clickCount ?? ''}`)).toEqual([
      'mouseMoved:',
      'mousePressed:1',
      'mouseReleased:1',
      'mousePressed:2',
      'mouseReleased:2',
    ]);
    expect(events[1]).toMatchObject({ buttons: 1, modifiers: 8 });
  });

  it('checks where every event lands before sending it', async () => {
    const log: string[] = [];
    const input = createCdpInput({
      send: async (method) => {
        log.push(method);
      },
      beforeInput: async (point) => {
        log.push(point ? `check ${point.x},${point.y}` : 'check focus');
      },
    });
    await input.clickAt(1, 2, { button: 'left', clickCount: 1, modifiers: [] });
    await input.typeText('a');
    expect(log).toEqual([
      'check 1,2',
      'Input.dispatchMouseEvent',
      'check 1,2',
      'Input.dispatchMouseEvent',
      'check 1,2',
      'Input.dispatchMouseEvent',
      'check focus',
      'Input.dispatchKeyEvent',
      'check focus',
      'Input.dispatchKeyEvent',
    ]);
  });

  it('stops sending when the check refuses', async () => {
    const send = vi.fn(async () => {});
    const input = createCdpInput({
      send,
      beforeInput: async () => {
        throw new ControlError('refused', 'another site');
      },
    });
    await expect(input.typeText('x')).rejects.toMatchObject({ code: 'refused' });
    expect(send).not.toHaveBeenCalled();
  });
});

describe('keyboard guard', () => {
  it('runs before every keyboard event and inserted text, Backspace and Enter included', async () => {
    const log: string[] = [];
    const input = createCdpInput({
      send: async (method, params) => {
        log.push(`${method}:${String(params.type ?? params.text)}:${String(params.key ?? '')}`);
      },
      beforeKeyboard: async () => {
        log.push('check');
      },
    });
    await input.keys(chordEvents({ modifiers: [], key: keyDefinition('Backspace')! }));
    await input.keys(chordEvents({ modifiers: [], key: keyDefinition('Enter')! }));
    await input.typeText('a');
    await input.insert('é');
    const sends = log.filter((l) => l !== 'check');
    expect(sends).toHaveLength(7);
    // Each event comes right after its own check.
    log.forEach((l, i) => {
      if (l !== 'check') expect(log[i - 1]).toBe('check');
    });
  });

  it('sends nothing, not even Backspace, when the guard refuses', async () => {
    const send = vi.fn(async () => {});
    const input = createCdpInput({
      send,
      beforeKeyboard: async () => {
        throw new ControlError('refused', 'password field');
      },
    });
    await expect(
      input.keys(chordEvents({ modifiers: [], key: keyDefinition('Backspace')! })),
    ).rejects.toMatchObject({ code: 'refused' });
    await expect(input.typeText('x')).rejects.toMatchObject({ code: 'refused' });
    expect(send).not.toHaveBeenCalled();
  });
});

describe('closed shadow roots', () => {
  const host = (inner: object[], type = 'closed') => ({
    nodeName: 'DIV',
    shadowRoots: [{ nodeName: '#document-fragment', shadowRootType: type, children: inner }],
  });

  it('finds frames and password fields inside closed roots only', () => {
    expect(closedShadowRisk(host([{ nodeName: 'IFRAME' }]))).toEqual({
      frame: true,
      secret: false,
    });
    expect(
      closedShadowRisk(host([{ nodeName: 'INPUT', attributes: ['type', 'PASSWORD'] }])),
    ).toEqual({ frame: false, secret: true });
    expect(
      closedShadowRisk(
        host([{ nodeName: 'INPUT', attributes: ['autocomplete', 'one-time-code'] }]),
      ),
    ).toEqual({ frame: false, secret: true });
    // Open roots and user-agent roots are page script's to read.
    expect(closedShadowRisk(host([{ nodeName: 'IFRAME' }], 'open'))).toEqual({
      frame: false,
      secret: false,
    });
    // A closed root nested in an open one still counts.
    expect(closedShadowRisk(host([host([{ nodeName: 'IFRAME' }])], 'open'))).toEqual({
      frame: true,
      secret: false,
    });
  });

  it('judges input as unchecked when the protocol cannot describe the node', async () => {
    const t = await inputTarget(
      {
        call: async (_fn, _args, opts) =>
          opts?.byValue === false ? { objectId: 'n1' } : { ok: true, secret: false },
        send: async () => {
          throw new Error('No node');
        },
      },
      { x: 1, y: 1 },
    );
    expect(t.frame).toMatch(/could not inspect/);
  });
});

describe('targets', () => {
  it('needs a visible, stable, enabled, uncovered element for a click', () => {
    const need = { enabled: true, uncovered: true };
    const info = {
      found: true,
      count: 1,
      visible: true,
      stable: true,
      enabled: true,
      covered: null,
    };
    expect(targetReady(info, need)).toBe(true);
    expect(targetReady({ ...info, covered: 'div.modal' }, need)).toBe(false);
    expect(
      targetError({ ...info, covered: 'div.modal', desc: 'button' }, 'b', 0, need, 5000).message,
    ).toBe(
      'button matched, but the agent cannot act on it: another element covers it: div.modal. Waited 5000 ms.',
    );
    expect(targetError({ found: false, count: 0 }, 'nope', 0, need, 5000).code).toBe('no_match');
  });
});
