import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = readFileSync(path.join(here, 'preload.cjs'), 'utf8');

type FakeEl = {
  id: string;
  textContent: string;
  style: { cssText: string };
  setAttribute: () => void;
  remove: () => void;
};

function fakeDocument(withBody: boolean) {
  const nodes = new Map<string, FakeEl>();
  const ready: Array<() => void> = [];
  const body = {
    appendChild: (el: FakeEl) => {
      nodes.set(el.id, el);
    },
  };
  const doc = {
    body: withBody ? body : null,
    getElementById: (id: string) => nodes.get(id) ?? null,
    createElement: () => {
      const el: FakeEl = {
        id: '',
        textContent: '',
        style: { cssText: '' },
        setAttribute: () => {},
        remove: () => nodes.delete(el.id),
      };
      return el;
    },
    addEventListener: (_e: string, fn: () => void) => ready.push(fn),
  };
  return {
    doc,
    banner: () => nodes.get('agent-hub-local-server-banner') ?? null,
    attachBody: () => {
      doc.body = body;
    },
    load: () => {
      doc.body = body;
      ready.splice(0).forEach((fn) => fn());
    },
  };
}

function run(initial: unknown, withBody = true, automation: unknown = null) {
  const listeners = new Map<string, (event: unknown, data: unknown) => void>();
  const electron = {
    contextBridge: { exposeInMainWorld: () => {} },
    ipcRenderer: {
      invoke: vi.fn(),
      send: vi.fn(),
      removeListener: vi.fn(),
      on: (channel: string, l: (event: unknown, data: unknown) => void) =>
        listeners.set(channel, l),
      sendSync: (channel: string) =>
        channel === 'local-server:status'
          ? initial
          : channel === 'automation:banner'
            ? automation
            : null,
    },
  };
  const dom = fakeDocument(withBody);
  new Function('require', 'process', 'document', src)(
    () => electron,
    { platform: 'darwin' },
    dom.doc,
  );
  const push = (status: unknown) => listeners.get('local-server:status')?.({}, status);
  const pushAutomation = (text: unknown) => listeners.get('automation:banner')?.({}, text);
  const automationBanner = () => dom.doc.getElementById('agent-hub-automation-banner');
  return { ...dom, push, pushAutomation, automationBanner };
}

describe('preload local server banner', () => {
  it('shows the banner when the page loads while the server is down', () => {
    const r = run({ state: 'restarting', message: 'restarting now' }, false);
    expect(r.banner()).toBeNull();
    r.load();
    expect(r.banner()?.textContent).toBe('restarting now');
  });

  it('tracks pushed status and clears once the server is running', () => {
    const r = run({ state: 'running', message: null });
    expect(r.banner()).toBeNull();
    r.push({ state: 'restarting', message: 'down' });
    expect(r.banner()?.textContent).toBe('down');
    r.push({ state: 'failed', message: 'gave up' });
    expect(r.banner()?.textContent).toBe('gave up');
    r.push({ state: 'running', message: null });
    expect(r.banner()).toBeNull();
  });

  it('renders the latest status when a queued draw fires after recovery', () => {
    const r = run({ state: 'restarting', message: 'restarting now' }, false);
    r.attachBody();
    r.push({ state: 'running', message: null });
    expect(r.banner()).toBeNull();
    r.load();
    expect(r.banner()).toBeNull();
  });
});

describe('preload automated turns banner', () => {
  it('shows the text main sends and clears on null', () => {
    const r = run({ state: 'running', message: null }, true, 'Automated turn running');
    expect(r.automationBanner()?.textContent).toBe('Automated turn running');
    r.pushAutomation('2 automated turns running');
    expect(r.automationBanner()?.textContent).toBe('2 automated turns running');
    r.pushAutomation(null);
    expect(r.automationBanner()).toBeNull();
    // The local server banner is separate.
    expect(r.banner()).toBeNull();
  });
});
