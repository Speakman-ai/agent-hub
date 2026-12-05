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
 * Child targets: the recorder attaches every out-of-process iframe and
 * worker of the tab (Target.setAutoAttach with flatten) and hands their
 * sessions here; nothing attaches a second client. Fetch is enabled per
 * session, so while rules exist each child session of an interceptable type
 * gets the same patterns, and its paused requests are answered on the
 * session they arrived on. New children are made to wait for the debugger
 * while rules exist (`waitForDebuggerOnStart`), so Fetch is on before their
 * first request; they are resumed right after, with a deadline. A child that
 * detaches takes its paused requests with it.
 *
 * Binding: a rule applies while the tab's top-level page shows the site it
 * was set up on. On the page session it touches only responses that site's
 * documents use (`interceptConsumer`); in a child target it touches every
 * request, since the frame or worker belongs to that page.
 *
 * Service workers: requests a worker makes (its fetches, cache filling) pause
 * on its session. A page request the worker answers from its cache never
 * reaches the network, so no rule sees it; the controller offers bypassing
 * the worker for the tab (Network.setBypassServiceWorker) for that.
 */
import {
  INTERCEPT_HANDLE_TIMEOUT_MS,
  INTERCEPT_MAX_RULES,
  applyHeaderChanges,
  interceptActionLabel,
  fetchUrlPattern,
  interceptNeedsResponse,
  matchInterceptRule,
  type InterceptReach,
  type InterceptRule,
  type InterceptRuleSpec,
} from '../shared/utils/devtoolsControl.js';

/** Child target types whose requests rules reach. */
export const INTERCEPT_CHILD_TYPES: ReadonlySet<string> = new Set([
  'iframe',
  'worker',
  'shared_worker',
  'service_worker',
]);

/** A new child target held at start is resumed after at most this long. */
export const CHILD_RESUME_TIMEOUT_MS = 1000;

export interface InterceptTransport {
  /** A command on the tab's page session, or on a child target's session. */
  command(method: string, params?: object, sessionId?: string): Promise<any>;
  /** Child target sessions attached now (the recorder's). */
  childTargets?(): Array<{ sessionId: string | null; type: string }>;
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
  /** Paused requests not answered yet, by `${session}|${requestId}`: their deadline timers. */
  const pending = new Map<
    string,
    { deadline: unknown; delay: unknown | null; requestId: string; session: string | undefined }
  >();
  /** Child target sessions rules reach, by session id: their target type. */
  const children = new Map<string, string>();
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

  /** Fire and forget on a child session: it may be gone by now. */
  function childCommand(session: string, method: string, params: object): Promise<void> {
    return transport.command(method, params, session).then(
      () => {},
      (err: unknown) =>
        log(`[intercept] ${method} on ${session} failed: ${(err as Error)?.message ?? err}`),
    );
  }

  /**
   * While rules exist, new children of `session` (the page when undefined)
   * wait for the debugger at start, so Fetch is on before they send anything.
   */
  function holdChildren(session: string | undefined, hold: boolean): Promise<void> {
    const params = { autoAttach: true, waitForDebuggerOnStart: hold, flatten: true };
    if (session) return childCommand(session, 'Target.setAutoAttach', params);
    return transport.command('Target.setAutoAttach', params).then(
      () => {},
      (err: unknown) =>
        log(`[intercept] Target.setAutoAttach failed: ${(err as Error)?.message ?? err}`),
    );
  }

  function learnChildren() {
    for (const c of transport.childTargets?.() ?? []) {
      if (c.sessionId && INTERCEPT_CHILD_TYPES.has(c.type)) children.set(c.sessionId, c.type);
    }
  }

  function applyPatterns(): Promise<void> {
    sync = sync.then(async () => {
      if (disposed && !enabled) return;
      const live = disposed ? [] : patterns();
      try {
        if (live.length) {
          await transport.command('Fetch.enable', { patterns: live });
          const was = enabled;
          enabled = true;
          learnChildren();
          await Promise.all([
            ...[...children.keys()].map((s) =>
              childCommand(s, 'Fetch.enable', { patterns: live }).then(() =>
                was ? undefined : holdChildren(s, true),
              ),
            ),
            was ? Promise.resolve() : holdChildren(undefined, true),
          ]);
        } else if (enabled) {
          enabled = false;
          await Promise.all([
            ...[...children.keys()].flatMap((s) => [
              childCommand(s, 'Fetch.disable', {}),
              holdChildren(s, false),
            ]),
            holdChildren(undefined, false),
          ]);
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

  /**
   * A child target attached (Target.attachedToTarget, seen before the
   * recorder resumes it). While rules exist, Fetch goes on its session first
   * thing, then the target runs: right after, or after the deadline.
   */
  function onAttached(params: any): void {
    const session = typeof params?.sessionId === 'string' ? params.sessionId : '';
    const type = String(params?.targetInfo?.type ?? '');
    if (!session || !INTERCEPT_CHILD_TYPES.has(type) || disposed) return;
    children.set(session, type);
    if (!enabled) return;
    const live = patterns();
    if (!live.length) return;
    // Sent synchronously: commands on one session run in order, so this is
    // in effect before the recorder's Runtime.runIfWaitingForDebugger.
    const enable = childCommand(session, 'Fetch.enable', { patterns: live });
    // After the recorder's own setAutoAttach for the child (sent in the same
    // event dispatch), so grandchildren are held too.
    queueMicrotask(() => {
      if (enabled && children.has(session)) void holdChildren(session, true);
    });
    if (params?.waitingForDebugger) {
      let resumed = false;
      const resume = () => {
        if (resumed) return;
        resumed = true;
        clearTimer(timer);
        void childCommand(session, 'Runtime.runIfWaitingForDebugger', {});
      };
      const timer = setTimer(resume, CHILD_RESUME_TIMEOUT_MS);
      void enable.then(resume);
    }
  }

  /** A child target went: Chromium dropped its paused requests with it. */
  function onDetached(params: any): void {
    const session = typeof params?.sessionId === 'string' ? params.sessionId : '';
    if (!session) return;
    children.delete(session);
    for (const [key, p] of [...pending]) {
      if (p.session !== session) continue;
      clearTimer(p.deadline);
      if (p.delay !== null) clearTimer(p.delay);
      pending.delete(key);
    }
  }

  /** Answer a paused request once, on its session; later answers (the deadline, a delay) do nothing. */
  function answer(key: string, method: string, params: object): void {
    const p = pending.get(key);
    if (!p) return;
    pending.delete(key);
    clearTimer(p.deadline);
    if (p.delay !== null) clearTimer(p.delay);
    const { requestId, session } = p;
    const send = (m: string, extra: object) =>
      session
        ? transport.command(m, { requestId, ...extra }, session)
        : transport.command(m, { requestId, ...extra });
    send(method, params).catch((err: unknown) => {
      // The request may be gone (the page navigated); nothing waits on it then.
      log(`[intercept] ${method} failed: ${(err as Error)?.message ?? err}`);
      if (method !== 'Fetch.continueRequest') send('Fetch.continueRequest', {}).catch(() => {});
    });
  }

  function letThrough(key: string) {
    answer(key, 'Fetch.continueRequest', {});
  }

  function recordHit(rule: InterceptRule, networkId: string | undefined) {
    rule.hits++;
    if (networkId) {
      hits.set(networkId, `${rule.id} ${interceptActionLabel(rule)}`);
      while (hits.size > MAX_HITS) hits.delete(hits.keys().next().value as string);
    }
    changed();
  }

  /** Fetch.requestPaused on the tab's page session, or on a child's (`session`). */
  function onPaused(params: any, session?: string): void {
    const requestId = typeof params?.requestId === 'string' ? params.requestId : '';
    const key = `${session ?? ''}|${requestId}`;
    if (!requestId || pending.has(key)) return;
    const deadline = setTimer(() => {
      if (pending.has(key)) {
        log(`[intercept] request ${requestId} not answered in ${handleTimeoutMs} ms; continued`);
        letThrough(key);
      }
    }, handleTimeoutMs);
    pending.set(key, { deadline, delay: null, requestId, session });
    try {
      handle(key, params, session);
    } catch (err) {
      log(`[intercept] handler failed: ${(err as Error)?.message ?? err}`);
      letThrough(key);
    }
  }

  function handle(key: string, params: any, session: string | undefined) {
    if (disposed) return letThrough(key);
    const responseStage =
      params.responseStatusCode !== undefined || params.responseErrorReason !== undefined;
    const rule = matchInterceptRule(rules, {
      url: String(params.request?.url ?? ''),
      method: String(params.request?.method ?? 'GET'),
      resourceType: String(params.resourceType ?? 'Other'),
      pageOrigin: transport.pageOrigin(),
      frameOrigin:
        !session && typeof params.frameId === 'string'
          ? transport.frameOrigin(params.frameId)
          : null,
      responseStage,
      childTarget: !!session,
    });
    // A failed response has nothing to modify.
    if (!rule || params.responseErrorReason !== undefined) return letThrough(key);
    const networkId = typeof params.networkId === 'string' ? params.networkId : undefined;
    recordHit(rule, networkId);
    const requestHeaders = headerList(params.request?.headers);
    switch (rule.action) {
      case 'block':
        return answer(key, 'Fetch.failRequest', { errorReason: 'BlockedByClient' });
      case 'delay': {
        const p = pending.get(key);
        if (!p) return;
        p.delay = setTimer(() => letThrough(key), rule.delayMs ?? 0);
        return;
      }
      case 'stub':
        return answer(key, 'Fetch.fulfillRequest', {
          responseCode: rule.status ?? 200,
          responseHeaders: stubHeaders(rule, requestHeaders),
          body: Buffer.from(rule.body ?? '', 'utf8').toString('base64'),
        });
      case 'modify': {
        if (!responseStage) {
          return answer(key, 'Fetch.continueRequest', {
            headers: applyHeaderChanges(requestHeaders, rule.requestHeaders),
          });
        }
        const status = rule.status ?? Number(params.responseStatusCode);
        const headers = applyHeaderChanges(
          headerList(params.responseHeaders),
          rule.responseHeaders,
        );
        if (rule.body !== undefined) {
          return answer(key, 'Fetch.fulfillRequest', {
            responseCode: status,
            responseHeaders: withoutLengthHeaders(headers),
            body: Buffer.from(rule.body, 'utf8').toString('base64'),
          });
        }
        return answer(key, 'Fetch.continueResponse', {
          responseCode: status,
          responseHeaders: headers,
        });
      }
    }
  }

  return {
    onPaused,
    onAttached,
    onDetached,
    /** Child targets the rules reach now, by kind. */
    reach(): InterceptReach {
      learnChildren();
      const out: InterceptReach = { frames: 0, workers: 0, serviceWorkers: 0 };
      for (const type of children.values()) {
        if (type === 'iframe') out.frames++;
        else if (type === 'service_worker') out.serviceWorkers++;
        else out.workers++;
      }
      return out;
    },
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
      children.clear();
      hits.clear();
    },
  };
}

export type TabInterceptor = ReturnType<typeof createTabInterceptor>;
