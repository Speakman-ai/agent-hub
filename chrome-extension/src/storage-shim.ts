/**
 * `chrome.debugger` does not expose the DOMStorage and IndexedDB protocol
 * domains, which the shared inspector's storage op uses. This answers those
 * commands in the same shape from the page's main frame instead, read in an
 * isolated world (the page's own scripts cannot see or replace what reads
 * there) through Runtime, which the debugger does allow.
 *
 * The inspector names the origin it checked policy for; a read whose page is
 * now on another origin fails rather than returning that other site's data.
 * Masking stays the inspector's: it gets the raw entries, as from Chromium.
 */
export type Send = (method: string, params?: object) => Promise<any>;

const WORLD = 'agenthub-storage';
/** Values longer than this are cut; the agent sees at most 200 characters of one anyway. */
const VALUE_CHARS = 2000;
const MAX_KEYS = 10_000;

export function isShimmedStorageCommand(method: string): boolean {
  return method.startsWith('DOMStorage.') || method.startsWith('IndexedDB.');
}

function requestedOrigin(params: any): string | null {
  const id = params?.storageId ?? params ?? {};
  if (typeof id.securityOrigin === 'string') return id.securityOrigin;
  if (typeof id.storageKey === 'string') return id.storageKey.replace(/\/$/, '');
  return null;
}

function expression(kind: 'local' | 'session' | 'idb'): string {
  if (kind === 'idb') {
    return `(async () => ({
      origin: location.origin,
      names: typeof indexedDB !== 'undefined' && typeof indexedDB.databases === 'function'
        ? (await indexedDB.databases()).map((d) => d && d.name).filter((n) => typeof n === 'string')
        : [],
    }))()`;
  }
  const area = kind === 'local' ? 'localStorage' : 'sessionStorage';
  return `(() => {
    const s = ${area};
    const entries = [];
    for (let i = 0; i < s.length && i < ${MAX_KEYS}; i++) {
      const k = s.key(i);
      if (k === null) continue;
      entries.push([k, String(s.getItem(k) ?? '').slice(0, ${VALUE_CHARS})]);
    }
    return { origin: location.origin, entries };
  })()`;
}

async function evaluateInMainFrame(send: Send, expr: string): Promise<any> {
  const tree = await send('Page.getFrameTree', {});
  const frameId = tree?.frameTree?.frame?.id;
  if (typeof frameId !== 'string') throw new Error('The tab has no main frame to read.');
  const world = await send('Page.createIsolatedWorld', { frameId, worldName: WORLD });
  const contextId = world?.executionContextId;
  if (typeof contextId !== 'number')
    throw new Error('Could not open a reading context in the tab.');
  const res = await send('Runtime.evaluate', {
    expression: expr,
    contextId,
    returnByValue: true,
    awaitPromise: true,
    silent: true,
  });
  if (res?.exceptionDetails) {
    throw new Error(
      `Reading storage failed: ${res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? 'error'}`,
    );
  }
  return res?.result?.value;
}

function checkOrigin(got: unknown, want: string | null): void {
  if (!want || got !== want) {
    throw new Error(
      `The tab is on ${typeof got === 'string' ? got : 'another page'}, not ${want ?? 'the checked origin'}; storage was not read.`,
    );
  }
}

/** Answer a DOMStorage or IndexedDB command; throws for ones the inspector does not use. */
export async function runShimmedStorageCommand(
  method: string,
  params: any,
  send: Send,
): Promise<any> {
  if (method.endsWith('.enable') || method.endsWith('.disable')) return {};
  if (method === 'DOMStorage.getDOMStorageItems') {
    const want = requestedOrigin(params);
    const kind = params?.storageId?.isLocalStorage === false ? 'session' : 'local';
    const v = await evaluateInMainFrame(send, expression(kind));
    checkOrigin(v?.origin, want);
    return { entries: Array.isArray(v?.entries) ? v.entries : [] };
  }
  if (method === 'IndexedDB.requestDatabaseNames') {
    const want = requestedOrigin(params);
    const v = await evaluateInMainFrame(send, expression('idb'));
    checkOrigin(v?.origin, want);
    return { databaseNames: Array.isArray(v?.names) ? v.names : [] };
  }
  throw new Error(`${method} is not available in Chrome's extension debugger.`);
}
