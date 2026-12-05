/**
 * Request interception for one debug browser tab, over the DevTools
 * protocol's Fetch domain, on the recorder's own client.
 *
 * With Fetch enabled every request that matches one of its patterns pauses
 * until a client answers it, so this is built to never leave one waiting:
 * - Fetch is enabled only while rules exist, with one pattern per rule
 *   (`fetchUrlPattern`), at the stage the rule needs.
 * - A paused request that no rule takes (another method or type, or the tab
 *   is on another site than the rule was set up on) is continued at once.
 * - Every paused request gets a deadline (`INTERCEPT_HANDLE_TIMEOUT_MS`);
 *   whatever happened to its handler, it is continued then.
 * - `dispose` disables Fetch, which lets every paused request through, and
 *   continues delayed ones. The controller calls it when the tab closes, the
 *   connection drops, the window closes or someone presses Reset.
 *
 * Only the tab's own page target is intercepted: requests of out-of-process
 * iframes and of service workers are not.
 */
import {
  INTERCEPT_HANDLE_TIMEOUT_MS,
  INTERCEPT_MAX_RULES,
  applyHeaderChanges,
  interceptActionLabel,
  fetchUrlPattern,
  interceptNeedsResponse,
  matchInterceptRule,
  type InterceptRule,
  type InterceptRuleSpec,
} from '../shared/utils/devtoolsControl.js';

export interface InterceptTransport {
  /** A command on the tab's page session. */
  command(method: string, params?: object): Promise<any>;
  /** The tab's document origin now; null when unknown. */
  pageOrigin(): string | null;
  /** The security origin of a frame of the tab by its protocol frame id; null when unknown. */
  frameOrigin(frameId: string): string | null;
}

export interface InterceptorOptions {
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  log?: (message: string) => void;
  handleTimeoutMs?: number;
  /** Rules or their hit counts changed. */
  onChange?: () => void;
}

/** Requests the rules acted on, kept for the network list; oldest out first. */
const MAX_HITS = 500;

type Header = { name: string; value: string };

function headerList(h: unknown): Header[] {
  if (Array.isArray(h)) {
    return h
      .filter((x) => x && typeof x.name === 'string')
      .map((x) => ({ name: String(x.name), value: String(x.value ?? '') }));
  }
  if (h && typeof h === 'object') {
    return Object.entries(h as Record<string, unknown>).map(([name, value]) => ({
      name,
      value: String(value ?? ''),
    }));
  }
  return [];
}

function hasHeader(headers: Header[], name: string): boolean {
  return headers.some((h) => h.name.toLowerCase() === name.toLowerCase());
}

/** A stub's headers: what the rule set, a content type guessed from the body, CORS for fetches. */
export function stubHeaders(rule: InterceptRuleSpec, requestHeaders: Header[]): Header[] {
  const headers = applyHeaderChanges([], rule.responseHeaders);
  if (!hasHeader(headers, 'content-type')) {
    const body = (rule.body ?? '').trim();
    const json = /^[[{]/.test(body) || body === 'null';
    headers.push({
      name: 'Content-Type',
      value: json ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
    });
  }
  // A stubbed cross-origin fetch still meets the CORS check; answer as the
  // real API would for the page that asked.
  const origin = requestHeaders.find((h) => h.name.toLowerCase() === 'origin')?.value;
  if (origin && !hasHeader(headers, 'access-control-allow-origin')) {
    headers.push({ name: 'Access-Control-Allow-Origin', value: origin });
    headers.push({ name: 'Access-Control-Allow-Credentials', value: 'true' });
  }
  return headers;
}

/** Headers a rewritten body makes wrong. */
function withoutLengthHeaders(headers: Header[]): Header[] {
  return headers.filter(
    (h) => !['content-length', 'content-encoding'].includes(h.name.toLowerCase()),
  );
}

export function createTabInterceptor(transport: InterceptTransport, opts: InterceptorOptions = {}) {
  const now = opts.now ?? Date.now;
  const setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const log = opts.log ?? (() => {});
  const handleTimeoutMs = opts.handleTimeoutMs ?? INTERCEPT_HANDLE_TIMEOUT_MS;
  const rules: InterceptRule[] = [];
  const hits = new Map<string, string>();
  /** Paused requests not answered yet: their deadline timers. */
  const pending = new Map<string, { deadline: unknown; delay: unknown | null }>();
  let nextRule = 1;
  let enabled = false;
  let disposed = false;
  /** Serializes Fetch.enable / disable so the last rule change wins. */
  let sync: Promise<void> = Promise.resolve();

  const changed = () => opts.onChange?.();

  function patterns() {
    return rules.map((r) => ({
      urlPattern: fetchUrlPattern(r.url),
      requestStage: interceptNeedsResponse(r) ? 'Response' : 'Request',
      // Fetch takes one type per pattern; several are matched here instead.
      ...(r.resourceType?.length === 1 ? { resourceType: r.resourceType[0] } : {}),
    }));
  }

  function applyPatterns(): Promise<void> {
    sync = sync.then(async () => {
      if (disposed && !enabled) return;
      const live = disposed ? [] : patterns();
      try {
        if (live.length) {
          await transport.command('Fetch.enable', { patterns: live });
          enabled = true;
        } else if (enabled) {
          enabled = false;
          await transport.command('Fetch.disable', {});
        }
      } catch (err) {
        log(`[intercept] Fetch update failed: ${(err as Error)?.message ?? err}`);
        throw err;
      }
    });
    const done = sync;
    sync = sync.catch(() => {});
    return done;
  }

  /** Answer a paused request once; later answers (the deadline, a delay) do nothing. */
  function answer(requestId: string, method: string, params: object): void {
    const p = pending.get(requestId);
    if (!p) return;
    pending.delete(requestId);
    clearTimer(p.deadline);
    if (p.delay !== null) clearTimer(p.delay);
    transport.command(method, { requestId, ...params }).catch((err: unknown) => {
      // The request may be gone (the page navigated); nothing waits on it then.
      log(`[intercept] ${method} failed: ${(err as Error)?.message ?? err}`);
      if (method !== 'Fetch.continueRequest') {
        transport.command('Fetch.continueRequest', { requestId }).catch(() => {});
      }
    });
  }

  function letThrough(requestId: string) {
    answer(requestId, 'Fetch.continueRequest', {});
  }

  function recordHit(rule: InterceptRule, networkId: string | undefined) {
    rule.hits++;
    if (networkId) {
      hits.set(networkId, `${rule.id} ${interceptActionLabel(rule)}`);
      while (hits.size > MAX_HITS) hits.delete(hits.keys().next().value as string);
    }
    changed();
  }

  /** Fetch.requestPaused on the tab's page session. */
  function onPaused(params: any): void {
    const requestId = typeof params?.requestId === 'string' ? params.requestId : '';
    if (!requestId || pending.has(requestId)) return;
    const deadline = setTimer(() => {
      if (pending.has(requestId)) {
        log(`[intercept] request ${requestId} not answered in ${handleTimeoutMs} ms; continued`);
        letThrough(requestId);
      }
    }, handleTimeoutMs);
    pending.set(requestId, { deadline, delay: null });
    try {
      handle(requestId, params);
    } catch (err) {
      log(`[intercept] handler failed: ${(err as Error)?.message ?? err}`);
      letThrough(requestId);
    }
  }

  function handle(requestId: string, params: any) {
    if (disposed) return letThrough(requestId);
    const responseStage =
      params.responseStatusCode !== undefined || params.responseErrorReason !== undefined;
    const rule = matchInterceptRule(rules, {
      url: String(params.request?.url ?? ''),
      method: String(params.request?.method ?? 'GET'),
      resourceType: String(params.resourceType ?? 'Other'),
      pageOrigin: transport.pageOrigin(),
      frameOrigin:
        typeof params.frameId === 'string' ? transport.frameOrigin(params.frameId) : null,
      responseStage,
    });
    // A failed response has nothing to modify.
    if (!rule || params.responseErrorReason !== undefined) return letThrough(requestId);
    const networkId = typeof params.networkId === 'string' ? params.networkId : undefined;
    recordHit(rule, networkId);
    const requestHeaders = headerList(params.request?.headers);
    switch (rule.action) {
      case 'block':
        return answer(requestId, 'Fetch.failRequest', { errorReason: 'BlockedByClient' });
      case 'delay': {
        const p = pending.get(requestId);
        if (!p) return;
        p.delay = setTimer(() => letThrough(requestId), rule.delayMs ?? 0);
        return;
      }
      case 'stub':
        return answer(requestId, 'Fetch.fulfillRequest', {
          responseCode: rule.status ?? 200,
          responseHeaders: stubHeaders(rule, requestHeaders),
          body: Buffer.from(rule.body ?? '', 'utf8').toString('base64'),
        });
      case 'modify': {
        if (!responseStage) {
          return answer(requestId, 'Fetch.continueRequest', {
            headers: applyHeaderChanges(requestHeaders, rule.requestHeaders),
          });
        }
        const status = rule.status ?? Number(params.responseStatusCode);
        const headers = applyHeaderChanges(
          headerList(params.responseHeaders),
          rule.responseHeaders,
        );
        if (rule.body !== undefined) {
          return answer(requestId, 'Fetch.fulfillRequest', {
            responseCode: status,
            responseHeaders: withoutLengthHeaders(headers),
            body: Buffer.from(rule.body, 'utf8').toString('base64'),
          });
        }
        return answer(requestId, 'Fetch.continueResponse', {
          responseCode: status,
          responseHeaders: headers,
        });
      }
    }
  }

  return {
    onPaused,
    /** Add a rule set up on `origin`; resolves once Fetch pauses its requests. */
    async add(spec: InterceptRuleSpec, origin: string | null): Promise<InterceptRule> {
      if (disposed) throw new Error('Interception for this tab was torn down.');
      if (rules.length >= INTERCEPT_MAX_RULES) {
        throw new Error(
          `A tab holds at most ${INTERCEPT_MAX_RULES} interception rules. Remove one first.`,
        );
      }
      const rule: InterceptRule = {
        ...spec,
        id: `r${nextRule++}`,
        origin,
        createdAt: now(),
        hits: 0,
      };
      rules.push(rule);
      try {
        await applyPatterns();
      } catch (err) {
        rules.splice(rules.indexOf(rule), 1);
        await applyPatterns().catch(() => {});
        throw err;
      }
      changed();
      return { ...rule };
    },
    /** Remove one rule or all; the number removed. */
    async remove(id: string | 'all'): Promise<number> {
      const before = rules.length;
      if (id === 'all') rules.splice(0, rules.length);
      else {
        const i = rules.findIndex((r) => r.id === id);
        if (i >= 0) rules.splice(i, 1);
      }
      const removed = before - rules.length;
      if (removed) {
        await applyPatterns().catch(() => {});
        changed();
      }
      return removed;
    },
    list: (): InterceptRule[] => rules.map((r) => ({ ...r })),
    /** What the rules did to requests, by protocol request id. */
    hits: (): Record<string, string> => Object.fromEntries(hits),
    pendingCount: () => pending.size,
    /**
     * Tear down: rules go, Fetch is disabled (Chromium then lets paused
     * requests through) and delayed ones are continued. `connected` false
     * when the protocol client is already gone, so nothing is sent.
     */
    async dispose(connected = true): Promise<void> {
      if (disposed) return;
      disposed = true;
      rules.splice(0, rules.length);
      for (const id of [...pending.keys()]) {
        if (connected) letThrough(id);
        else {
          const p = pending.get(id)!;
          clearTimer(p.deadline);
          if (p.delay !== null) clearTimer(p.delay);
          pending.delete(id);
        }
      }
      if (connected) await applyPatterns().catch(() => {});
      else enabled = false;
      hits.clear();
    },
  };
}

export type TabInterceptor = ReturnType<typeof createTabInterceptor>;
