/**
 * Session replay for this app. Records the page with rrweb and sends the last minutes
 * to Agent Hub when something fails. When continuous recording is turned on for the
 * project in Agent Hub, it sends the whole visit instead.
 *
 * All text and every input value is masked before it leaves the browser, and addresses
 * lose their query and fragment. Requests carry no cookie of any site. Visitors whose
 * browser sends Global Privacy Control or Do Not Track are not recorded.
 *
 * The key is public. It can only add recordings to this project.
 */
type ReplayEvent = { type: number; timestamp: number; data: unknown };

interface RecordFunction {
  // rrweb's own option types differ between its versions.
  (options: any): (() => void) | undefined;
  takeFullSnapshot?: (isCheckout?: boolean) => void;
}

export interface ReplayOptions {
  /** `record` of the rrweb package. */
  record: RecordFunction;
  /** The recording address of Agent Hub. */
  endpoint: string;
  key: string;
  /** Host names where nothing is recorded. Names under them count too. */
  testHosts: string[];
}

const FULL_SNAPSHOT = 2;
const META = 4;
const MINUTE = 60_000;
const KEPT_MS = 3 * MINUTE;
const BETWEEN_ERRORS_MS = 30_000;
/** Agent Hub takes no more events in one part. */
const MAX_EVENTS = 10_000;
/** Below what Agent Hub takes in one request. */
const MAX_BYTES = 12 * 1024 * 1024;
/** Half of what one recording may hold. A page that is larger is not recorded. */
const MAX_SNAPSHOT_BYTES = 5 * 1024 * 1024;
/** Recordings in a row of which Agent Hub stored nothing, before the recorder gives up. */
const MAX_REFUSED = 3;
/**
 * What a request may hold that has to outlive the page. Browsers refuse more than 64 KiB
 * for all such requests together.
 */
const LEAVING_BYTES = 60 * 1024;
/** With this much waiting, a part is sent before its time. */
const EARLY_BYTES = 32 * 1024;
const CONFIG_LIMIT_MS = 5000;
const SEND_LIMIT_MS = 20_000;

const isTestHost = (testHosts: string[]): boolean => {
  const { hostname, protocol } = window.location;
  if (!protocol.startsWith('http')) return true;
  return ['localhost', '127.0.0.1', '[::1]', ...testHosts].some(
    (host) => hostname === host || hostname.endsWith(`.${host}`),
  );
};

const optedOut = (): boolean => {
  const nav = navigator as Navigator & { globalPrivacyControl?: boolean };
  return nav.globalPrivacyControl === true || nav.doNotTrack === '1';
};

/** The key does not count any more. */
const isRevoked = (status: number): boolean => status === 401 || status === 403;
/** Sent again it would be refused again, unlike when Agent Hub is busy or away. */
const isRefusal = (status: number): boolean =>
  status >= 400 && status < 500 && status !== 408 && status !== 429;

/** Addresses can carry sign-in links and searches. */
const withoutQuery = (event: ReplayEvent): ReplayEvent => {
  const data = event.data as { href?: string } | undefined;
  if (event.type !== META || typeof data?.href !== 'string') return event;
  return { ...event, data: { ...data, href: data.href.replace(/[?#].*$/, '') } };
};

/** Resolves with a function that stops recording. Never rejects and never throws. */
export async function startReplayRecorder(options: ReplayOptions): Promise<() => void> {
  const { record, endpoint, key, testHosts } = options;
  const nothing = () => {};
  if (typeof window === 'undefined' || isTestHost(testHosts) || optedOut()) return nothing;
  const headers = { 'Content-Type': 'application/json', 'X-RUM-Token': key };
  // `omit`: the browser sends no cookie to Agent Hub and keeps none from it.
  const common = { mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer' } as const;

  let policy: {
    /** Of all visits, when the project samples in two steps. */
    effectiveReplaySampleRate?: number | null;
    sampleRate?: number | null;
    continuous?: boolean;
    flushIntervalMs?: number | null;
  };
  try {
    const res = await fetch(`${endpoint}/config`, {
      ...{ ...common, headers },
      signal: AbortSignal.timeout(CONFIG_LIMIT_MS),
    });
    // Turned off for this key, or Agent Hub is away: the page goes on without it.
    if (!res.ok) return nothing;
    policy = await res.json();
  } catch {
    return nothing;
  }
  if (Math.random() >= (policy.effectiveReplaySampleRate ?? policy.sampleRate ?? 1)) return nothing;

  const sizeOf = (text: string) => new TextEncoder().encode(text).length;
  const bodyOf = (events: ReplayEvent[]) =>
    JSON.stringify({ events, meta: { page: window.location.pathname } });
  const post = (path: string, body: string, keepalive: boolean) =>
    fetch(endpoint + path, {
      ...common,
      ...{ method: 'POST', headers, body, keepalive },
      signal: AbortSignal.timeout(SEND_LIMIT_MS),
    });
  const hasSnapshot = (events: ReplayEvent[]) => events.some((e) => e.type === FULL_SNAPSHOT);

  /** Not sent, or sent and not confirmed. */
  let kept: ReplayEvent[] = [];
  let stopRecording: (() => void) | undefined;
  let stopped = false;

  const snapshotNow = () => {
    try {
      record.takeFullSnapshot?.(true);
    } catch {
      // The recording has ended.
    }
  };

  let soon: ReturnType<typeof setTimeout> | undefined;
  /**
   * Events arrive in the middle of rrweb's own work, a new snapshot included. What can ask
   * for another snapshot must not happen inside of that, or one would nest in the other.
   */
  const afterEvent = (work: () => unknown) => {
    soon ??= setTimeout(() => {
      soon = undefined;
      if (!stopped) work();
    }, 0);
  };

  // When something fails: the last minutes

  let nextErrorAt = -Infinity;
  /** Errors in a row whose recording was not stored, and those that were refused. */
  let errorsLost = 0;
  let errorsRefused = 0;

  const keepLastMinutes = () => {
    const oldest = Date.now() - KEPT_MS;
    const starts = kept.flatMap((e, i) => (e.type === FULL_SNAPSHOT ? [i] : []));
    const from = starts.filter((i) => kept[i]!.timestamp <= oldest).pop();
    if (from) kept = kept.slice(kept[from - 1]?.type === META ? from - 1 : from);
    if (kept.length > MAX_EVENTS) {
      kept = [];
      afterEvent(snapshotNow);
    }
  };

  const onError = async () => {
    if (Date.now() < nextErrorAt || !hasSnapshot(kept)) return;
    // Set before the answer, which can take a while: a page can fail many times a second.
    nextErrorAt = Date.now() + BETWEEN_ERRORS_MS * 2 ** Math.min(errorsLost, 6);
    let events = kept;
    let body = bodyOf(events);
    // Too much for one request: leave out the oldest part, up to the next snapshot.
    while (sizeOf(body) > MAX_BYTES) {
      const first = events.findIndex((e) => e.type === FULL_SNAPSHOT);
      const next = events.findIndex((e, i) => i > first && e.type === FULL_SNAPSHOT);
      if (next < 0) return;
      events = events.slice(next);
      body = bodyOf(events);
    }
    let status = 0;
    try {
      status = (await post('', body, sizeOf(body) <= LEAVING_BYTES)).status;
    } catch {
      // No answer.
    }
    if (status >= 200 && status < 300) {
      errorsLost = 0;
      errorsRefused = 0;
      return;
    }
    // A later failure sends it, after a wait that grows.
    errorsLost++;
    if (isRefusal(status)) errorsRefused++;
    if (isRevoked(status) || errorsRefused >= MAX_REFUSED) stop();
  };

  // Continuous: the whole visit, in parts of one recording

  let stream = crypto.randomUUID();
  /** Of all in `kept`, and of what came since the last try. */
  let allBytes = 0;
  let keptBytes = 0;
  let lastFlush = -Infinity;
  let sending = false;
  /** Tries in a row without an answer, or with one that says Agent Hub is busy. */
  let failures = 0;
  /** A large request that failed is not repeated before this. */
  let retryAt = 0;
  let refused = 0;
  /** An ordinary request ends with the page. One that outlives it takes up room meanwhile. */
  let onItsWay = { count: 0, outlivingBytes: 0 };
  /**
   * How many events Agent Hub has confirmed: the number of the first one in `kept`. Every
   * request says which event it begins with, and Agent Hub leaves out what it has. So what
   * had no answer is sent again, and it does not matter which request arrives first.
   */
  let confirmed = 0;

  const path = () => `/${stream}/events?from=${confirmed}`;

  /** Go on in a new recording. Not for ever: what refuses each new one will not change. */
  const startAfresh = () => {
    refused = confirmed === 0 ? refused + 1 : 0;
    if (refused >= MAX_REFUSED) return stop();
    stream = crypto.randomUUID();
    kept = [];
    allBytes = 0;
    keptBytes = 0;
    confirmed = 0;
    sending = false;
    failures = 0;
    retryAt = 0;
    lastFlush = -Infinity;
    snapshotNow();
  };

  const isFull = () => kept.length >= MAX_EVENTS || allBytes >= MAX_BYTES;

  /** Send what is waiting. It is kept until Agent Hub has confirmed it. */
  const flush = async (): Promise<void> => {
    if (stopped) return;
    // Agent Hub has been away for long.
    if (isFull()) return startAfresh();
    if (Date.now() < retryAt) return;
    // The first request has to hold the snapshot everything else builds on.
    if (sending || !kept.length || (confirmed === 0 && !hasSnapshot(kept))) return;
    const count = kept.length;
    const body = bodyOf(kept);
    const bytes = sizeOf(body);
    if (bytes > MAX_BYTES) return startAfresh();
    const outlives = bytes <= LEAVING_BYTES;
    const to = stream;
    sending = true;
    onItsWay = { count, outlivingBytes: outlives ? bytes : 0 };
    keptBytes = 0;
    lastFlush = Date.now();
    let status = 0;
    try {
      status = (await post(path(), body, outlives)).status;
    } catch {
      // No answer. It may be stored all the same.
    }
    // Another recording has begun meanwhile.
    if (stopped || to !== stream) return;
    sending = false;
    if (status >= 200 && status < 300) {
      kept = kept.slice(count);
      confirmed += count;
      allBytes = keptBytes;
      failures = 0;
    } else if (isRevoked(status)) {
      // The key was revoked.
      stop();
    } else if (isRefusal(status)) {
      // This recording is full or closed. Go on in a new one.
      startAfresh();
    } else {
      failures++;
      if (!outlives) retryAt = Date.now() + MINUTE * 2 ** Math.min(failures - 1, 4);
    }
  };

  const addToVisit = (event: ReplayEvent) => {
    const size = JSON.stringify(event).length;
    keptBytes += size;
    allBytes += size;
    const waiting =
      confirmed === 0 || failures > 0 || keptBytes >= EARLY_BYTES || kept.length >= MAX_EVENTS / 2;
    // The first snapshot goes at once: it is often too large to be sent when the page is
    // left, and without it a short visit leaves nothing.
    if (isFull() || (waiting && Date.now() - lastFlush >= MINUTE)) afterEvent(flush);
  };

  /** The page is still there and may come back, so an ordinary request is safe. */
  const onHidden = () => {
    if (document.visibilityState === 'hidden') void flush();
  };

  /** As many events as fit, from the beginning: a replay cannot skip any. */
  const beginningOf = (events: ReplayEvent[], room: number): ReplayEvent[] => {
    let left = room - sizeOf(bodyOf([]));
    const fits = events.findIndex((e) => (left -= sizeOf(JSON.stringify(e)) + 1) < 0);
    return fits < 0 ? events : events.slice(0, fits);
  };

  const onLeave = (leaving: { persisted?: boolean }) => {
    // Kept by the browser for the back button, and goes on from there.
    if (leaving.persisted) return void flush();
    // One request, with all that is not confirmed or its beginning. What is on its way may
    // still arrive, before this one or after it, or end with the page.
    const last = beginningOf(kept, LEAVING_BYTES - (sending ? onItsWay.outlivingBytes : 0));
    const known = sending && onItsWay.outlivingBytes ? onItsWay.count : 0;
    if (last.length <= known || (confirmed === 0 && !hasSnapshot(last))) return;
    void post(path(), bodyOf(last), true).catch(() => {});
  };

  function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    clearTimeout(soon);
    kept = [];
    window.removeEventListener('pagehide', onLeave);
    document.removeEventListener('visibilitychange', onHidden);
    window.removeEventListener('error', onError);
    window.removeEventListener('unhandledrejection', onError);
    stopRecording?.();
  }

  let timer: ReturnType<typeof setInterval> | undefined;
  try {
    stopRecording = record({
      emit: (event: ReplayEvent) => {
        if (stopped) return;
        // Too large to be of use, and to be captured again and again on a visitor's machine.
        if (event.type === FULL_SNAPSHOT && sizeOf(JSON.stringify(event)) > MAX_SNAPSHOT_BYTES) {
          return stop();
        }
        kept.push(withoutQuery(event));
        if (policy.continuous) addToVisit(event);
        else if (event.type === FULL_SNAPSHOT || kept.length > MAX_EVENTS) keepLastMinutes();
      },
      // The parts of a visit build on one snapshot. More of them only make it larger.
      ...(policy.continuous ? {} : { checkoutEveryNms: MINUTE }),
      maskAllInputs: true,
      maskTextSelector: '*',
    });
  } catch {
    return nothing;
  }
  // The first snapshot is taken before `record` returns.
  if (stopped) {
    stopRecording?.();
    return nothing;
  }

  if (policy.continuous) {
    timer = setInterval(() => void flush(), Math.max(MINUTE, policy.flushIntervalMs ?? 5 * MINUTE));
    window.addEventListener('pagehide', onLeave);
    document.addEventListener('visibilitychange', onHidden);
  } else {
    window.addEventListener('error', onError);
    window.addEventListener('unhandledrejection', onError);
  }
  return stop;
}
