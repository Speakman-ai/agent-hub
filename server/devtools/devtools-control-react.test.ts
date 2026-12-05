import { describe, expect, it, vi } from 'vitest';
import { runDevtoolsReActStep, type DevtoolsDriveFn } from './devtools-react.js';
import {
  controlAuditArgs,
  controlDescription,
  formatControlData,
} from './devtools-control-react.js';
import {
  hubDevtoolsSitePolicy,
  localDevtoolsSitePolicy,
  type DevtoolsSiteCheck,
  type HubSitePolicyClient,
} from './devtools-site-policy.js';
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
import type { DevtoolsControlData } from '../../shared/utils/devtoolsControl.js';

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

function tab(url: string, id = 1): DevtoolsTabInfo {
  return {
    id,
    url,
    title: 'Secret title',
    active: true,
    loading: false,
    capture: { state: 'recording', since: 0 },
    documentOrigin: new URL(url).origin,
  };
}

/**
 * A browser profile gate as the Hub's works: blocked refuses, `ask` raises
 * an approval for gated ops, control kinds ask unless the site is allowed.
 * `approve` answers each approval.
 */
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

function okData(op: string, extra: Partial<DevtoolsControlData> = {}): DevtoolsControlData {
  return { op: op as DevtoolsControlData['op'], summary: `did ${op}`, ...extra };
}

/** A browser on `url`; control ops answer with `answer` (or a plain success). */
function fakeDrive(url: string, answer?: (a: DevtoolsAction) => DevtoolsResult) {
  const calls: Array<{ action: DevtoolsAction; opts?: { expectOrigin?: string | null } }> = [];
  const drive: DevtoolsDriveFn = vi.fn(async (_s, a, opts): Promise<DevtoolsResult> => {
    calls.push({ action: a as DevtoolsAction, opts });
    if (a.op === 'tabs') return { ok: true, tab: tab(url), data: { op: 'tabs', tabs: [tab(url)] } };
    if (answer) return answer(a as DevtoolsAction);
    return { ok: true, tab: tab(url), data: okData(a.op) };
  });
  return { drive, calls, acted: () => calls.filter((c) => c.action.op !== 'tabs') };
}

async function step(
  raw: Record<string, unknown>,
  site: Site,
  opts: { approve?: boolean; answer?: (a: DevtoolsAction) => DevtoolsResult } = {},
) {
  const { gate, asked } = fakeGate(opts.approve ?? true);
  const d = fakeDrive(SITES[site], opts.answer);
  const audit = vi.fn();
  const out = await runDevtoolsReActStep('s-1', action(raw), {
    context: { drive: d.drive },
    sitePolicy: localDevtoolsSitePolicy(gate),
    audit,
  });
  return { out, asked, ...d, audit };
}

type Outcome = 'run' | 'ask' | 'refuse';

async function decide(raw: Record<string, unknown>, site: Site): Promise<Outcome> {
  const { out, asked, acted } = await step(raw, site, { approve: true });
  if (out.hostExit !== 0) return 'refuse';
  expect(acted().length).toBe(1);
  return asked.length ? 'ask' : 'run';
}

const OPS: Record<string, Record<string, unknown>> = {
  click: { tool: 'devtools', op: 'click', target: '#go' },
  type: { tool: 'devtools', op: 'type', target: '#q', text: 'hi' },
  scroll: { tool: 'devtools', op: 'scroll', direction: 'down' },
  emulate: { tool: 'devtools', op: 'emulate', device: 'iphone-15' },
  evaluate: { tool: 'devtools', op: 'evaluate', expression: 'document.title' },
  set_cookie: { tool: 'devtools', op: 'set_cookie', name: 'a', value: 'b' },
  set_storage: { tool: 'devtools', op: 'set_storage', key: 'k', value: 'v' },
  intercept: { tool: 'devtools', op: 'intercept', url: '*/api/*', action: 'block' },
  status: { tool: 'devtools', op: 'status' },
};

/** The approval decision per op and origin. */
const TABLE: Record<keyof typeof OPS, Record<Site, Outcome>> = {
  click: { loopback: 'run', allowed: 'run', ask: 'ask', unlisted: 'run', blocked: 'refuse' },
  type: { loopback: 'run', allowed: 'run', ask: 'ask', unlisted: 'run', blocked: 'refuse' },
  scroll: { loopback: 'run', allowed: 'run', ask: 'run', unlisted: 'run', blocked: 'refuse' },
  emulate: { loopback: 'run', allowed: 'run', ask: 'run', unlisted: 'run', blocked: 'refuse' },
  evaluate: { loopback: 'run', allowed: 'run', ask: 'ask', unlisted: 'ask', blocked: 'refuse' },
  set_cookie: { loopback: 'run', allowed: 'run', ask: 'ask', unlisted: 'ask', blocked: 'refuse' },
  set_storage: { loopback: 'run', allowed: 'run', ask: 'ask', unlisted: 'ask', blocked: 'refuse' },
  intercept: { loopback: 'run', allowed: 'run', ask: 'ask', unlisted: 'ask', blocked: 'refuse' },
  status: { loopback: 'run', allowed: 'run', ask: 'run', unlisted: 'run', blocked: 'run' },
};

describe('devtools control ops: approval decision per op and origin', () => {
  for (const [op, sites] of Object.entries(TABLE)) {
    for (const [site, want] of Object.entries(sites)) {
      it(`${op} on ${site}: ${want}`, async () => {
        expect(await decide(OPS[op], site as Site)).toBe(want);
      });
    }
  }

  it('asks with the kind as the approval action, on the tab site, describing the op', async () => {
    const { asked } = await step(OPS.evaluate, 'unlisted');
    expect(asked[0]).toMatchObject({
      op: 'devtools_evaluate',
      url: 'https://unlisted.example.org/',
      askUnlessAllowed: true,
    });
    expect(asked[0].description).toContain('document.title');
    const click = await step(OPS.click, 'ask');
    expect(click.asked[0]).toMatchObject({ op: 'devtools_input', gated: true });
    expect(click.asked[0].askUnlessAllowed).toBeUndefined();
  });

  it('a denied approval refuses without acting and halts the batch', async () => {
    const { out, acted } = await step(OPS.evaluate, 'unlisted', { approve: false });
    expect(out.hostExit).toBe(1);
    expect(out.hostDetail).toBe('approval_denied');
    expect(out.haltRemaining).toBeTruthy();
    expect(acted()).toHaveLength(0);
  });

  it('pins the op to the site it checked', async () => {
    const { acted } = await step(OPS.click, 'allowed');
    expect(acted()[0].opts?.expectOrigin).toBe('https://allowed.example.com');
    expect(acted()[0].action).toMatchObject({ op: 'click', tab: 1 });
  });

  it('navigate is judged by its destination, not the page it leaves', async () => {
    const away = await step(
      { tool: 'devtools', op: 'navigate', url: 'https://allowed.example.com/x' },
      'blocked',
      { answer: (a) => ({ ok: true, tab: tab(SITES.allowed), data: okData(a.op) }) },
    );
    expect(away.out.hostExit).toBe(0);
    const into = await step(
      { tool: 'devtools', op: 'navigate', url: 'blocked.example.com/x' },
      'loopback',
    );
    expect(into.out.hostExit).toBe(1);
    expect(into.out.hostDetail).toBe('blocked_domain');
    expect(into.acted()).toHaveLength(0);
    const ask = await step(
      { tool: 'devtools', op: 'navigate', url: 'https://ask.example.com/' },
      'loopback',
    );
    expect(ask.out.hostExit).toBe(0);
    expect(ask.asked).toHaveLength(0);
  });

  it('a blank new tab is a success, and the batch can go on to navigate it', async () => {
    const blank: DevtoolsTabInfo = {
      ...tab(SITES.loopback, 2),
      url: '',
      title: 'New Tab',
      documentOrigin: null,
    };
    const { gate } = fakeGate(true);
    const drive: DevtoolsDriveFn = vi.fn(async (_s, a): Promise<DevtoolsResult> => {
      if (a.op === 'tabs') return { ok: true, tab: blank, data: { op: 'tabs', tabs: [blank] } };
      if (a.op === 'new_tab')
        return { ok: true, tab: blank, data: okData('new_tab', { summary: 'Opened tab 2.' }) };
      return {
        ok: true,
        tab: tab('https://allowed.example.com/x', 2),
        data: okData(a.op, {
          page: {
            url: 'https://allowed.example.com/x',
            title: 'X',
            navigated: true,
            loading: false,
          },
        }),
      };
    });
    const deps = { context: { drive }, sitePolicy: localDevtoolsSitePolicy(gate), audit: vi.fn() };
    const opened = await runDevtoolsReActStep(
      's-1',
      action({ tool: 'devtools', op: 'new_tab' }),
      deps,
    );
    expect(opened.hostExit).toBe(0);
    expect(opened.haltRemaining).toBeUndefined();
    const nav = await runDevtoolsReActStep(
      's-1',
      action({ tool: 'devtools', op: 'navigate', url: 'https://allowed.example.com/x' }),
      deps,
    );
    expect(nav.hostExit).toBe(0);
    // An about:blank page another site wrote into is still judged by that site.
    const written = await runDevtoolsReActStep('s-1', action({ tool: 'devtools', op: 'new_tab' }), {
      ...deps,
      context: {
        drive: async (_s, a): Promise<DevtoolsResult> => ({
          ok: true,
          tab: { ...blank, url: 'about:blank', documentOrigin: 'https://blocked.example.com' },
          data: okData(a.op),
        }),
      },
    });
    expect(written.hostExit).toBe(1);
  });

  it('new_tab onto a blocked site is refused before it opens', async () => {
    const r = await step(
      { tool: 'devtools', op: 'new_tab', url: 'https://blocked.example.com/' },
      'loopback',
    );
    expect(r.out.hostExit).toBe(1);
    expect(r.acted()).toHaveLength(0);
  });

  it('status on a blocked tab with an open prompt withholds the dialog', async () => {
    const prompt = { type: 'prompt' as const, message: 'Enter your bank PIN', url: SITES.blocked };
    for (const op of ['status', 'intercept_list', 'reset'] as const) {
      const r = await step({ tool: 'devtools', op }, 'blocked', {
        answer: (a) => ({
          ok: true,
          tab: tab(SITES.blocked),
          data: okData(a.op, {
            page: { url: SITES.blocked, title: 'Secret title', navigated: false, loading: false },
            dialog: prompt,
            dialogsHandled: [{ ...prompt, accepted: true }],
            status: {
              rules: [],
              emulation: { timezone: 'Asia/Tokyo' },
              throttle: {},
              dialog: prompt,
              humanReset: null,
            },
          }),
        }),
      });
      expect(r.out.hostExit, op).toBe(0);
      expect(r.out.markdown, op).not.toContain('bank PIN');
      expect(r.out.markdown, op).not.toContain('Secret title');
      expect(r.out.markdown, op).toContain('Asia/Tokyo');
    }
  });

  it("withholds a blocked child frame's dialog text on an allowed tab, wherever it appears", async () => {
    const framed = {
      type: 'confirm' as const,
      message: 'Approve transfer of $9,000?',
      url: 'https://blocked.example.com/frame',
    };
    const own = { type: 'alert' as const, message: 'Saved your draft', url: SITES.allowed };
    for (const op of ['status', 'click'] as const) {
      const r = await step(op === 'status' ? OPS.status : OPS.click, 'allowed', {
        answer: (a) => ({
          ok: true,
          tab: tab(SITES.allowed),
          data: okData(a.op, {
            summary:
              'The page opened a confirm dialog and waits for an answer, so the op stopped there.',
            dialog: framed,
            dialogsHandled: [
              { ...framed, accepted: false },
              { ...own, accepted: true },
            ],
            status: { rules: [], emulation: {}, throttle: {}, dialog: framed, humanReset: null },
          }),
        }),
      });
      expect(r.out.hostExit, op).toBe(0);
      expect(r.out.markdown, op).not.toContain('9,000');
      expect(r.out.markdown, op).toContain('text withheld');
      expect(r.out.markdown, op).toContain('blocked.example.com');
      // A dialog from the tab's own allowed site is shown.
      expect(r.out.markdown, op).toContain('Saved your draft');
    }
  });

  it('a failure on a page the agent may not read withholds its message', async () => {
    const r = await step(OPS.click, 'allowed', {
      answer: (a) => ({
        ok: false,
        op: a.op,
        code: 'busy',
        error:
          'A confirm dialog is open on this tab ("Enter your bank PIN") at https://blocked.example.com/account/42',
        tab: tab('https://blocked.example.com/account/42'),
      }),
    });
    expect(r.out.hostExit).toBe(1);
    expect(r.out.markdown).not.toContain('bank PIN');
    expect(r.out.markdown).not.toContain('/account/42');
    expect(r.out.markdown).toContain('busy');
    expect(r.out.haltRemaining).toContain('blocked.example.com');
    // A failure on an allowed page keeps its message.
    const fine = await step(OPS.click, 'allowed', {
      answer: (a) => ({
        ok: false,
        op: a.op,
        code: 'no_match',
        error: 'No element matches "#go".',
        tab: tab(SITES.allowed),
      }),
    });
    expect(fine.out.markdown).toContain('No element matches');
  });

  it('status on a blocked tab answers without its address or title', async () => {
    const r = await step(OPS.status, 'blocked');
    expect(r.out.hostExit).toBe(0);
    expect(r.out.markdown).not.toContain('Secret title');
    expect(r.out.markdown).not.toContain('/page');
    expect(r.out.markdown).toContain('may not read');
  });

  it('a click that lands on a blocked site reports no content and halts', async () => {
    const r = await step(OPS.click, 'allowed', {
      answer: (a) => ({
        ok: true,
        tab: tab('https://blocked.example.com/secret'),
        data: okData(a.op, {
          page: {
            url: 'https://blocked.example.com/secret',
            title: 'Secret title',
            navigated: true,
            loading: false,
          },
        }),
      }),
    });
    expect(r.out.hostExit).toBe(1);
    expect(r.out.haltRemaining).toContain('blocked.example.com');
    expect(r.out.markdown).not.toContain('Secret title');
    expect(r.out.markdown).not.toContain('/secret');
  });

  it('an unreadable Hub policy refuses every op off loopback and runs loopback ones', async () => {
    const d = fakeDrive(SITES.allowed);
    const out = await runDevtoolsReActStep('s-1', action(OPS.click), {
      context: { drive: d.drive },
      sitePolicy: hubDevtoolsSitePolicy('s-1', null),
      audit: vi.fn(),
    });
    expect(out.hostExit).toBe(1);
    expect(d.acted()).toHaveLength(0);
    const local = fakeDrive(SITES.loopback);
    const ok = await runDevtoolsReActStep('s-1', action(OPS.evaluate), {
      context: { drive: local.drive },
      sitePolicy: hubDevtoolsSitePolicy('s-1', null),
      audit: vi.fn(),
    });
    expect(ok.hostExit).toBe(0);
  });
});

describe('devtools control ops through the Hub (desktop-run sessions)', () => {
  function hubClient(answer: (c: DevtoolsSiteCheck) => BrowserGateResult) {
    const authorize = vi.fn(async (_s: string, c: DevtoolsSiteCheck) => ({
      ok: true as const,
      result: answer(c),
    }));
    const client: HubSitePolicyClient = {
      supported: () => true,
      lookup: async () => ({
        ok: true,
        entries: [{ domain: 'blocked.example.com', policy: 'block' }],
      }),
      authorize,
    };
    return { client, authorize };
  }

  it('asks the Hub for an evaluate approval and acts once it is allowed', async () => {
    const { client, authorize } = hubClient(() => ({
      proceed: true,
      host: 'unlisted.example.org',
    }));
    const d = fakeDrive(SITES.unlisted);
    const out = await runDevtoolsReActStep('s-1', action(OPS.evaluate), {
      context: { drive: d.drive },
      sitePolicy: hubDevtoolsSitePolicy('s-1', client),
      audit: vi.fn(),
    });
    expect(out.hostExit).toBe(0);
    expect(authorize).toHaveBeenCalledWith(
      's-1',
      expect.objectContaining({ kind: 'evaluate', action: 'devtools_evaluate' }),
      expect.anything(),
    );
    expect(d.acted()).toHaveLength(1);
  });

  it('a Hub deny refuses a click', async () => {
    const { client, authorize } = hubClient(() => ({
      proceed: false,
      markdown: '## Denied on the Hub',
      hostDetail: 'approval_denied',
      summary: '',
      halt: 'denied',
    }));
    const d = fakeDrive(SITES.ask);
    const out = await runDevtoolsReActStep('s-1', action(OPS.click), {
      context: { drive: d.drive },
      sitePolicy: hubDevtoolsSitePolicy('s-1', client),
      audit: vi.fn(),
    });
    expect(authorize.mock.calls[0][1]).toMatchObject({ kind: 'input' });
    expect(out.hostExit).toBe(1);
    expect(out.markdown).toContain('Denied on the Hub');
    expect(d.acted()).toHaveLength(0);
  });

  it("refuses an op on a site the Hub's policy blocks without asking", async () => {
    const { client, authorize } = hubClient(() => ({ proceed: true, host: null }));
    const d = fakeDrive(SITES.blocked);
    const out = await runDevtoolsReActStep('s-1', action(OPS.scroll), {
      context: { drive: d.drive },
      sitePolicy: hubDevtoolsSitePolicy('s-1', client),
      audit: vi.fn(),
    });
    expect(out.hostExit).toBe(1);
    expect(authorize).not.toHaveBeenCalled();
    expect(d.acted()).toHaveLength(0);
  });
});

describe('devtools control audit and observations', () => {
  it('audits typed text, scripts and cookie values only as lengths and hashes', async () => {
    const typed = await step(
      { tool: 'devtools', op: 'type', target: '#pw', text: 'hunter2-secret' },
      'loopback',
    );
    const detail = typed.audit.mock.calls[0][0].detail as string;
    expect(detail).toContain('kind=input');
    expect(detail).toContain('chars=14');
    expect(detail).not.toContain('hunter2');
    const ev = await step(
      { tool: 'devtools', op: 'evaluate', expression: 'localStorage.secretThing' },
      'loopback',
    );
    expect(ev.audit.mock.calls[0][0].detail).not.toContain('secretThing');
    expect(
      controlAuditArgs(
        action({ tool: 'devtools', op: 'set_cookie', name: 'sid', value: 'tok123' }) as never,
      ),
    ).not.toContain('tok123');
  });

  it('the approval card shows the start of a script but not typed text', () => {
    expect(
      controlDescription(
        action({ tool: 'devtools', op: 'evaluate', expression: 'fetch("/x")' }) as never,
        'https://a.com',
      ),
    ).toContain('fetch("/x")');
    expect(
      controlDescription(
        action({ tool: 'devtools', op: 'type', text: 'my password' }) as never,
        'https://a.com',
      ),
    ).not.toContain('my password');
  });

  it('formats an evaluate result, an exception, an open dialog and the status', () => {
    const lines = formatControlData(tab(SITES.loopback), {
      op: 'evaluate',
      summary: 'Evaluated.',
      value: { type: 'object', text: '{"a":1}', chars: 9000, truncated: true },
      dialog: { type: 'confirm', message: 'Delete it?', url: SITES.loopback },
      status: {
        rules: [
          {
            id: 'r1',
            url: '*/api/*',
            action: 'stub',
            status: 200,
            origin: 'http://localhost:5173',
            createdAt: 0,
            hits: 3,
          },
        ],
        emulation: { device: 'iphone-15' },
        throttle: {
          network: {
            preset: 'slow3g',
            offline: false,
            latency: 2000,
            downloadThroughput: 1,
            uploadThroughput: 1,
          },
        },
        dialog: null,
        humanReset: null,
      },
    }).join('\n');
    expect(lines).toContain('{"a":1}');
    expect(lines).toContain('maxBytes');
    expect(lines).toContain('confirm dialog is open');
    expect(lines).toContain('r1 stub 200 */api/* · 3 hit(s)');
    expect(lines).toContain('Slow 3G');
    const thrown = formatControlData(null, {
      op: 'evaluate',
      summary: 'The script threw.',
      exception: {
        message: 'TypeError: x is undefined',
        stack: '    at <anonymous>:1:3',
        line: 1,
        column: 3,
      },
    }).join('\n');
    expect(thrown).toContain('threw at line 1:3: TypeError: x is undefined');
    expect(thrown).toContain('at <anonymous>:1:3');
  });

  it('marks intercepted requests in a network list', async () => {
    const d: DevtoolsDriveFn = async (_s, a) => {
      if (a.op === 'tabs')
        return {
          ok: true,
          tab: tab(SITES.loopback),
          data: { op: 'tabs', tabs: [tab(SITES.loopback)] },
        };
      return {
        ok: true,
        tab: tab(SITES.loopback),
        data: {
          op: 'network',
          total: 1,
          dropped: 0,
          lastId: 5,
          intercepted: { req5: 'r1 stub 200' },
          records: [
            {
              id: 5,
              ts: 0,
              pageUrl: SITES.loopback,
              kind: 'network',
              requestId: 'req5',
              method: 'GET',
              url: 'http://localhost:5173/api/x',
              resourceType: 'Fetch',
              state: 'finished',
              status: 200,
              statusText: 'OK',
              protocol: null,
              mimeType: null,
              requestHeaders: {},
              responseHeaders: {},
              initiator: null,
              timing: null,
              fromCache: false,
              fromServiceWorker: false,
              encodedSize: null,
              hasPostData: false,
              failure: null,
              redirects: [],
              documentUrl: SITES.loopback,
              target: { sessionId: null, type: 'page', url: '' },
            },
          ],
        },
      };
    };
    const out = await runDevtoolsReActStep('s-1', action({ tool: 'devtools', op: 'network' }), {
      context: { drive: d },
      audit: vi.fn(),
    });
    expect(out.markdown).toContain('[intercepted: r1 stub 200]');
  });
});

describe('evaluate in a frame is judged by the frame', () => {
  /** A page on `page` embedding a frame of `frameSite`; `frames` resolves it. */
  async function inFrame(page: Site, frameSite: Site, opts: { approve?: boolean } = {}) {
    const frameOrigin = new URL(SITES[frameSite]).origin;
    const frame = {
      id: 'AB'.repeat(16),
      parentId: 'MAIN',
      url: SITES[frameSite],
      origin: frameOrigin,
      outOfProcess: true,
    };
    const r = await step(
      { tool: 'devtools', op: 'evaluate', expression: 'document.title', frame: '#widget' },
      page,
      {
        approve: opts.approve,
        answer: (a) =>
          a.op === 'frames'
            ? { ok: true, tab: tab(SITES[page]), data: okData('frames', { frames: [frame] }) }
            : { ok: true, tab: tab(SITES[page]), data: okData(a.op) },
      },
    );
    const ran = r.acted().find((c) => c.action.op === 'evaluate');
    return { ...r, ran, frame };
  }

  it('an unlisted frame on an allowed page asks, naming the frame site and the page', async () => {
    const { asked, ran, out, frame } = await inFrame('allowed', 'unlisted');
    expect(out.hostExit).toBe(0);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({
      op: 'devtools_evaluate',
      url: 'https://unlisted.example.org/',
    });
    expect(asked[0].description).toContain(
      'in a frame of https://unlisted.example.org embedded in https://allowed.example.com',
    );
    // Run in the frame resolved, pinned to its site and to the tab's.
    expect(ran!.action).toMatchObject({ frame: frame.id, frameOrigin: frame.origin });
    expect(ran!.opts?.expectOrigin).toBe('https://allowed.example.com');
  });

  it('an allowed frame on an unlisted page runs without asking', async () => {
    const { asked, ran } = await inFrame('unlisted', 'allowed');
    expect(asked).toHaveLength(0);
    expect(ran).toBeDefined();
  });

  it('a blocked frame refuses without running, even on an allowed page', async () => {
    const { out, ran, asked } = await inFrame('allowed', 'blocked');
    expect(out.hostExit).toBe(1);
    expect(out.hostDetail).toBe('blocked_domain');
    expect(asked).toHaveLength(0);
    expect(ran).toBeUndefined();
  });

  it('a loopback frame is open, a denied approval runs nothing', async () => {
    expect((await inFrame('unlisted', 'loopback')).asked).toHaveLength(0);
    const denied = await inFrame('allowed', 'unlisted', { approve: false });
    expect(denied.out.hostDetail).toBe('approval_denied');
    expect(denied.ran).toBeUndefined();
  });

  it('a frame lookup that finds nothing runs nothing', async () => {
    const r = await step(
      { tool: 'devtools', op: 'evaluate', expression: '1', frame: 'url:nope' },
      'allowed',
      {
        answer: (a) =>
          a.op === 'frames'
            ? { ok: false, op: 'frames', code: 'no_match', error: 'No frame matches "url:nope".' }
            : { ok: true, tab: tab(SITES.allowed), data: okData(a.op) },
      },
    );
    expect(r.out.hostExit).toBe(1);
    expect(r.acted().some((c) => c.action.op === 'evaluate')).toBe(false);
  });

  it('frames lists sites, withholding the address of a frame the agent may not read', async () => {
    const r = await step({ tool: 'devtools', op: 'frames' }, 'allowed', {
      answer: () => ({
        ok: true,
        tab: tab(SITES.allowed),
        data: okData('frames', {
          frames: [
            {
              id: 'MAIN',
              parentId: null,
              url: SITES.allowed,
              origin: 'https://allowed.example.com',
              outOfProcess: false,
            },
            {
              id: 'B',
              parentId: 'MAIN',
              url: 'https://blocked.example.com/secret?token=1',
              origin: 'https://blocked.example.com',
              name: 'secret-name',
              outOfProcess: true,
            },
          ],
        }),
      }),
    });
    expect(r.out.hostExit).toBe(0);
    expect(r.out.markdown).toContain('MAIN (page) · https://allowed.example.com');
    expect(r.out.markdown).toContain('B (in MAIN) · https://blocked.example.com · out of process');
    expect(r.out.markdown).not.toContain('token=1');
    expect(r.out.markdown).not.toContain('secret-name');
  });

  it('intercept approval says the rule reaches frames and workers of other sites', async () => {
    const { asked } = await step(OPS.intercept, 'unlisted');
    expect(asked[0].description).toContain('embedded frames and workers whatever their own site');
  });
});
