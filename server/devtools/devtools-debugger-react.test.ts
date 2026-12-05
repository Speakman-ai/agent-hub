import { describe, expect, it, vi } from 'vitest';
import { runDevtoolsReActStep, type DevtoolsDriveFn } from './devtools-react.js';
import { debuggerAuditArgs, debuggerDescription } from './devtools-debugger-react.js';
import { localDevtoolsSitePolicy } from './devtools-site-policy.js';
import type {
  BrowserDomainGate,
  BrowserGateRequest,
  BrowserGateResult,
} from '../browser-domain-policy.js';
import {
  parseDevtoolsAction,
  type DevtoolsAction,
  type DevtoolsResult,
  type DevtoolsTabInfo,
} from '../../shared/utils/devtoolsTool.js';
import type {
  DevtoolsDebuggerAction,
  DevtoolsDebuggerData,
} from '../../shared/utils/devtoolsDebugger.js';

const action = (raw: Record<string, unknown>): DevtoolsAction => {
  const r = parseDevtoolsAction(raw);
  if (!r.ok) throw new Error(r.detail);
  return r.action;
};

const SITES = {
  loopback: 'http://localhost:5173/app',
  allowed: 'https://allowed.example.com/page',
  ask: 'https://ask.example.com/page',
  unlisted: 'https://unlisted.example.org/page',
  blocked: 'https://blocked.example.com/page',
} as const;
type Site = keyof typeof SITES;

function tab(url: string): DevtoolsTabInfo {
  return {
    id: 1,
    url,
    title: 'Title',
    active: true,
    loading: false,
    capture: { state: 'recording', since: 0 },
    documentOrigin: new URL(url).origin,
  };
}

function fakeGate(approve: boolean) {
  const asked: BrowserGateRequest[] = [];
  const hostOf = (u: string) => new URL(u).hostname;
  const policyOf = (host: string) =>
    host.startsWith('blocked.')
      ? 'block'
      : host.startsWith('ask.')
        ? 'ask'
        : host.startsWith('allowed.')
          ? 'allow'
          : null;
  const gate = (async (req: BrowserGateRequest): Promise<BrowserGateResult> => {
    const p = policyOf(hostOf(req.url!));
    if (p === 'block') {
      return {
        proceed: false,
        markdown: 'blocked',
        hostDetail: 'blocked_domain',
        summary: '',
        halt: 'blocked',
      };
    }
    const needs = (req.gated && p === 'ask') || (req.askUnlessAllowed && p !== 'allow');
    if (!needs) return { proceed: true, host: hostOf(req.url!) };
    asked.push(req);
    return approve
      ? { proceed: true, host: hostOf(req.url!) }
      : {
          proceed: false,
          markdown: '## denied',
          hostDetail: 'approval_denied',
          summary: '',
          halt: 'denied',
        };
  }) as BrowserDomainGate;
  gate.blockedBy = (url: string) => {
    try {
      return policyOf(hostOf(url)) === 'block' ? 'blocked.example.com' : null;
    } catch {
      return null;
    }
  };
  return { gate, asked };
}

const PAUSED: DevtoolsDebuggerData['paused'] = {
  reason: 'other',
  since: Date.now(),
  autoResumeAt: Date.now() + 30_000,
  hitBreakpoints: ['b1'],
  top: {
    index: 0,
    functionName: 'secretHandler',
    generated: { url: 'https://x/app.js', line: 3, column: 1 },
    source: { path: 'src/app.ts', line: 5, column: 1 },
    library: false,
  },
  frameCount: 1,
};

async function step(raw: Record<string, unknown>, site: Site, approve = true) {
  const { gate, asked } = fakeGate(approve);
  const url = SITES[site];
  const calls: Array<{ action: DevtoolsAction; opts?: { expectOrigin?: string | null } }> = [];
  const drive: DevtoolsDriveFn = vi.fn(async (_s, a, opts): Promise<DevtoolsResult> => {
    calls.push({ action: a as DevtoolsAction, opts });
    if (a.op === 'tabs') return { ok: true, tab: tab(url), data: { op: 'tabs', tabs: [tab(url)] } };
    return {
      ok: true,
      tab: tab(url),
      data: {
        op: (a as DevtoolsDebuggerAction).op,
        summary: `did ${a.op}`,
        paused: PAUSED,
        breakpoints: [
          {
            id: 'b1',
            file: 'src/app.ts',
            line: 5,
            keep: false,
            hits: 1,
            locations: [
              {
                generated: { url: 'https://x/app.js', line: 3, column: 1 },
                source: { path: 'src/app.ts', line: 5, column: 1 },
              },
            ],
          },
        ],
      },
    };
  });
  const audit = vi.fn();
  const out = await runDevtoolsReActStep('s-1', action(raw), {
    context: { drive },
    sitePolicy: localDevtoolsSitePolicy(gate),
    audit,
  });
  return { out, asked, calls, acted: () => calls.filter((c) => c.action.op !== 'tabs'), audit };
}

type Outcome = 'run' | 'ask' | 'refuse';
async function decide(raw: Record<string, unknown>, site: Site): Promise<Outcome> {
  const { out, asked, acted } = await step(raw, site);
  if (out.hostExit !== 0) return 'refuse';
  expect(acted().length).toBe(1);
  return asked.length ? 'ask' : 'run';
}

const OPS: Record<string, Record<string, unknown>> = {
  breakpoint: { tool: 'devtools', op: 'set_breakpoint', file: 'src/app.ts', line: 5 },
  logpoint: { tool: 'devtools', op: 'set_breakpoint', file: 'src/app.ts', line: 5, log: 'x={x}' },
  exceptions: { tool: 'devtools', op: 'pause_on_exceptions', state: 'uncaught' },
  evaluate: { tool: 'devtools', op: 'evaluate_on_frame', expression: 'x' },
  scope: { tool: 'devtools', op: 'scope' },
  stack: { tool: 'devtools', op: 'call_stack' },
  step: { tool: 'devtools', op: 'step_over' },
  resume: { tool: 'devtools', op: 'resume' },
  list: { tool: 'devtools', op: 'breakpoints' },
};

describe('debugger ops through the site policy', () => {
  it('decides each op by kind and site', async () => {
    const table: Record<string, Record<Site, Outcome>> = {};
    for (const [name, raw] of Object.entries(OPS)) {
      table[name] = {} as Record<Site, Outcome>;
      for (const site of Object.keys(SITES) as Site[]) table[name][site] = await decide(raw, site);
    }
    // Loopback is open for everything.
    for (const name of Object.keys(OPS)) expect(table[name].loopback).toBe('run');
    // Pausing and evaluating ask on every site not allowed.
    for (const name of ['breakpoint', 'logpoint', 'exceptions', 'evaluate']) {
      expect(table[name]).toEqual({
        loopback: 'run',
        allowed: 'run',
        ask: 'ask',
        unlisted: 'ask',
        blocked: 'refuse',
      });
    }
    // Scope values ask only on `ask` sites.
    expect(table.scope).toEqual({
      loopback: 'run',
      allowed: 'run',
      ask: 'ask',
      unlisted: 'run',
      blocked: 'refuse',
    });
    for (const name of ['stack', 'step']) {
      expect(table[name]).toMatchObject({ ask: 'run', unlisted: 'run', blocked: 'refuse' });
    }
  });

  it('always lets the agent resume, but shows nothing of a page it may not read', async () => {
    const { out, acted } = await step(OPS.resume, 'blocked');
    expect(acted().length).toBe(1);
    expect(out.hostExit).toBe(0);
    expect(out.markdown).not.toContain('secretHandler');
    expect(out.markdown).toContain('may not read');
    const list = await step(OPS.list, 'blocked');
    expect(list.out.markdown).toContain('b1 breakpoint src/app.ts:5');
    expect(list.out.markdown).not.toContain('app.js');
  });

  it('does not run a denied op and pins the op to the checked site', async () => {
    const denied = await step(OPS.breakpoint, 'unlisted', false);
    expect(denied.acted()).toHaveLength(0);
    expect(denied.out.hostExit).toBe(1);
    const ok = await step(OPS.breakpoint, 'loopback');
    expect(ok.acted()[0].opts?.expectOrigin).toBe('http://localhost:5173');
    expect(ok.out.markdown).toContain('## Devtools: set_breakpoint');
    expect(ok.out.markdown).toContain('Paused at breakpoint b1 in secretHandler at src/app.ts:5:1');
  });

  it('audits expressions only as length and hash, and describes the approval', () => {
    const a = action({
      op: 'set_breakpoint',
      file: 'src/app.ts',
      line: 5,
      condition: 'user.password === "x"',
    }) as DevtoolsDebuggerAction;
    expect(debuggerAuditArgs(a)).not.toContain('password');
    expect(debuggerDescription(a, 'https://ask.example.com')).toContain(
      'when this expression is true',
    );
    const e = action({
      op: 'evaluate_on_frame',
      expression: 'secretValue',
    }) as DevtoolsDebuggerAction;
    expect(debuggerAuditArgs(e)).toMatch(/^frame=0 chars=11 sha=[0-9a-f]{12}$/);
  });

  it('answers debugger ops on the cloud surfaces as desktop-only', async () => {
    const drive = vi.fn();
    const out = await runDevtoolsReActStep('s-1', action(OPS.breakpoint), {
      context: { drive },
      surface: { tool: 'preview', title: 'Preview', place: 'the preview', trailer: () => [] },
    });
    expect(out.markdown).toContain('desktop-only');
    expect(drive).not.toHaveBeenCalled();
  });
});
