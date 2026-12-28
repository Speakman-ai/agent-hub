/**
 * Why signing in to a QA environment did not work, from what its browser
 * recorded. The environment is reached over plain HTTP on a port that changes
 * every time, which breaks two things apps commonly rely on: session cookies
 * marked `Secure`, which the browser then drops, and fixed lists of allowed
 * hosts or origins. Both look like a wrong password to the person signing in.
 *
 * The rules are ordered by how much each piece of evidence proves: the app
 * naming its own host or origin check, the app naming the credentials, a cookie
 * that was set and never came back, then the bare status of the login request.
 */
import { isLoopbackHost } from './loopback-host.js';
import { recordedPreviewTraffic } from './browser-devtools.js';
import type { CaptureHeaders, NetworkRecord } from '../shared/utils/devtoolsCapture.js';
import type { QaSignInBlocker } from '../shared/utils/qaReadiness.js';

const MAX_BODIES = 6;
const MAX_BODY_BYTES = 4_000;
const BODY_LIMIT_MS = 3_000;

/** One response of the app. No cookie values and no request bodies. */
export interface SignInExchange {
  /** The browser record it comes from; later ones are higher. */
  id: number;
  method: string;
  /** Path only. */
  path: string;
  status: number | null;
  corsError: string | null;
  /** Start of the body, for refusals only. */
  body: string;
}

const LOGIN_PATH_RE = /log-?in|log-?on|sign-?in|auth|session|token/i;

export interface SignInEvidence {
  /** Cookies set as `Secure` over plain HTTP that no request carried. */
  droppedCookies: string[];
  refused: SignInExchange[];
  /** Absolute redirects from the app to another origin. */
  redirectedTo: string[];
  consoleErrors: string[];
}

const header = (headers: CaptureHeaders, name: string): string =>
  Object.entries(headers).find(([k]) => k.toLowerCase() === name)?.[1] ?? '';

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function pathOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

/** `Set-Cookie` lines as the recorder keeps them: one per line, values masked. */
function secureCookieNames(setCookie: string): string[] {
  return setCookie.split('\n').flatMap((line) => {
    const [pair = '', ...attrs] = line.split(';').map((p) => p.trim());
    const name = pair.split('=')[0]!.trim();
    return name && attrs.some((a) => a.toLowerCase() === 'secure') ? [name] : [];
  });
}

const cookieNames = (cookie: string): string[] =>
  cookie.split(';').map((p) => p.split('=')[0]!.trim());

/** Pure part of {@link collectSignInEvidence}: everything but the bodies. */
export function readSignInTraffic(
  requests: readonly NetworkRecord[],
  origin: string,
): Omit<SignInEvidence, 'consoleErrors'> {
  const own = requests.filter((r) => originOf(r.url) === origin);
  // Chromium keeps `Secure` cookies of a loopback address, plain HTTP or not.
  const drops = origin.startsWith('http:') && !isLoopbackHost(new URL(origin).hostname);

  const set = new Set<string>();
  const sent = new Set<string>();
  const redirectedTo = new Set<string>();
  for (const r of requests) {
    for (const hop of [...r.redirects, r]) {
      if (originOf(hop.url) !== origin) continue;
      for (const name of secureCookieNames(header(hop.responseHeaders, 'set-cookie'))) {
        set.add(name);
      }
      const location = header(hop.responseHeaders, 'location');
      const target = /^https?:/i.test(location) ? originOf(location) : null;
      if (target && target !== origin) redirectedTo.add(target);
    }
  }
  for (const r of own) {
    for (const name of cookieNames(header(r.requestHeaders, 'cookie'))) sent.add(name);
  }
  // Setting one without the flag as well makes it work, so it has to be missing.
  const droppedCookies = drops ? [...set].filter((name) => !sent.has(name)) : [];

  const refused = own.filter((r) => (r.status ?? 0) >= 400 || r.failure?.corsError);
  return {
    droppedCookies,
    redirectedTo: [...redirectedTo],
    refused: refused.map((r) => ({
      id: r.id,
      method: r.method,
      path: pathOf(r.url),
      status: r.status,
      corsError: r.failure?.corsError ?? null,
      body: '',
    })),
  };
}

/**
 * What the browser recorded, or only what came after the record `sinceId`. Null
 * when it was not recorded. Never throws.
 */
export async function collectSignInEvidence(
  browserId: string,
  origin: string,
  sinceId = 0,
): Promise<(SignInEvidence & { lastId: number }) | null> {
  try {
    const traffic = recordedPreviewTraffic(browserId, origin);
    if (!traffic) return null;
    const requests = traffic.requests.filter((r) => r.id > sinceId);
    const read = readSignInTraffic(requests, origin);
    const bodies = Promise.all(
      // The newest ones, which are about the sign-in that failed.
      read.refused.slice(-MAX_BODIES).map(async (r) => {
        r.body = (await traffic.readBody(r.id, MAX_BODY_BYTES).catch(() => null)) ?? '';
      }),
    );
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      bodies,
      new Promise((resolve) => (timer = setTimeout(resolve, BODY_LIMIT_MS))),
    ]);
    clearTimeout(timer);
    return {
      ...read,
      consoleErrors: traffic.consoleErrors,
      lastId: requests.reduce((max, r) => Math.max(max, r.id), sinceId),
    };
  } catch (err) {
    console.warn(`[qa-readiness] reading the sign-in evidence of ${browserId} failed:`, err);
    return null;
  }
}

const ALLOW_LIST_RE =
  /invalid host header|disallowed ?host|host(?:name)? .{0,80}(?:is )?not (?:allowed|permitted|in)|not an allowed host|blocked (?:hosts?|request)|allowed_?hosts|origin checking failed|(?:invalid|untrusted|disallowed|forbidden|unauthorized) origin|origin .{0,80}not (?:allowed|trusted|permitted)|not match any trusted origins|trusted_?origins|invalid server actions request/i;
const CREDENTIALS_RE =
  /(?:invalid|incorrect|wrong|bad) (?:user ?name|email|login|password|credentials?)|password (?:is )?(?:incorrect|invalid|wrong)|(?:user|account|email)(?: \S+)? (?:not found|does not exist)|(?:no|unable to find an?) (?:such )?(?:user|account)|credentials do not match|unable to log in with provided credentials|please enter a correct|invalid_credentials|credentialssignin/i;

/**
 * How the app answered the newest sign-in: `refused` when it said no to the
 * account, `server_error` when the login itself is broken or still starting.
 * Null when the traffic does not show it; the word of the QA agent stands then.
 */
export function signInAnswer(
  evidence: SignInEvidence | null,
  message: string | null,
): 'refused' | 'server_error' | null {
  if (message && CREDENTIALS_RE.test(message)) return 'refused';
  const last = evidence?.refused
    .filter((r) => r.method !== 'GET' && LOGIN_PATH_RE.test(r.path))
    .at(-1);
  if (!last) return null;
  if (CREDENTIALS_RE.test(last.body) || last.status === 401) return 'refused';
  return (last.status ?? 0) >= 500 ? 'server_error' : null;
}

interface Hint {
  match: RegExp;
  setting: string;
}

const COOKIE_HINTS: Hint[] = [
  {
    match: /^(sessionid|csrftoken)$/,
    setting: '`SESSION_COOKIE_SECURE` and `CSRF_COOKIE_SECURE` to False (Django)',
  },
  {
    match: /next-auth|authjs/,
    setting:
      '`NEXTAUTH_URL` / `AUTH_URL` to an http address, or `useSecureCookies: false` (Auth.js)',
  },
  { match: /better-auth/, setting: '`advanced.useSecureCookies: false` (Better Auth)' },
  { match: /^(laravel_session|XSRF-TOKEN)$/, setting: '`SESSION_SECURE_COOKIE=false` (Laravel)' },
  { match: /^connect\.sid$/, setting: '`cookie.secure: false` (express-session)' },
  { match: /^_\w+_session$/, setting: '`config.force_ssl = false` (Rails)' },
];
const ALLOW_LIST_HINTS: Hint[] = [
  { match: /origin checking failed|csrf_trusted/i, setting: '`CSRF_TRUSTED_ORIGINS` (Django)' },
  { match: /disallowed ?host|ALLOWED_HOSTS/i, setting: '`ALLOWED_HOSTS` (Django)' },
  { match: /server\.allowedHosts|vite/i, setting: '`server.allowedHosts` (Vite)' },
  { match: /blocked hosts?/i, setting: '`config.hosts` (Rails)' },
  { match: /invalid host header/i, setting: '`devServer.allowedHosts` (webpack)' },
  { match: /server actions/i, setting: '`serverActions.allowedOrigins` (Next.js)' },
  { match: /invalid origin/i, setting: 'the trusted origins of the sign-in library' },
];

const list = (names: readonly string[]) => names.map((n) => `\`${n}\``).join(', ');

export interface SignInDiagnosis {
  /** Null when the evidence does not settle it. */
  blocker: QaSignInBlocker | null;
  detail: string;
  nextStep: string;
}

function allowList(proof: string, seen: string): SignInDiagnosis {
  const hint = ALLOW_LIST_HINTS.find((h) => h.match.test(proof))?.setting;
  return {
    blocker: 'allow_list',
    detail: `The app refused the QA environment's address because of a fixed list of allowed hosts or origins. ${seen}`,
    nextStep: `The address changes with every QA environment, so relax the host or origin check for QA: ${
      hint ? `set ${hint} to accept any host` : 'accept any host, or the one the request came in on'
    }. Do it through an environment variable that only QA sets.`,
  };
}

/** The first line that says why, short enough for a sentence. */
function quote(text: string, match: RegExp): string {
  const plain = text
    .replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>|<[^>]+>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const at = plain.search(match);
  const from = Math.max(0, at - 60);
  return `"${plain.slice(from, from + 200).trim()}"`;
}

/**
 * Decide what blocked the sign-in. `message` is what the QA agent read on the
 * page; it only matters where the recorded traffic is silent.
 */
export function diagnoseSignIn(
  evidence: SignInEvidence | null,
  message: string | null,
): SignInDiagnosis {
  const ev = evidence ?? { droppedCookies: [], refused: [], redirectedTo: [], consoleErrors: [] };
  const said = [...ev.refused.map((r) => r.body), ...ev.consoleErrors, message ?? ''].filter(
    Boolean,
  );

  const refusedHost = said.find((t) => ALLOW_LIST_RE.test(t));
  if (refusedHost) {
    return allowList(refusedHost, `It said: ${quote(refusedHost, ALLOW_LIST_RE)}`);
  }
  const cors = ev.refused.find((r) => r.corsError);
  if (cors) {
    return allowList(
      cors.corsError!,
      `The browser blocked ${cors.method} ${cors.path}: ${cors.corsError}.`,
    );
  }
  const fixed = ev.redirectedTo.find((o) => isLoopbackHost(new URL(o).hostname));
  if (fixed) {
    return {
      blocker: 'allow_list',
      detail: `The app sends the browser to its configured address, ${fixed}, which is not where QA reaches it.`,
      nextStep:
        'Let the app build its links and redirects from the host of the request in QA, or use relative ones, instead of a fixed base URL setting.',
    };
  }
  const wrong = said.find((t) => CREDENTIALS_RE.test(t));
  if (wrong) {
    return {
      blocker: 'wrong_password',
      detail: `The app did not accept the test account. It said: ${quote(wrong, CREDENTIALS_RE)}`,
      nextStep:
        'Make the seed create the login saved under Test accounts, or save the username and password the seed creates.',
    };
  }
  if (ev.droppedCookies.length > 0) {
    const hint = COOKIE_HINTS.find((h) => ev.droppedCookies.some((n) => h.match.test(n)))?.setting;
    return {
      blocker: 'secure_cookie',
      detail: `The app marks ${list(ev.droppedCookies)} as \`Secure\`. The QA environment is served over plain HTTP, so the browser dropped it and the sign-in did not last.`,
      nextStep: `Turn off the \`Secure\` flag of the session cookie for QA${
        hint ? `: set ${hint}` : ', usually a cookie or session setting of the web framework'
      }. Do it through an environment variable that only QA sets.`,
    };
  }
  const post = ev.refused.find((r) => r.method === 'POST' && r.status === 401);
  if (post) {
    return {
      blocker: 'wrong_password',
      detail: `The app answered the sign-in (POST ${post.path}) with 401.`,
      nextStep:
        'Make the seed create the login saved under Test accounts, or save the username and password the seed creates.',
    };
  }
  const seen = ev.refused.at(-1);
  return {
    blocker: null,
    detail: [
      'Signing in did not work.',
      message ? `The page showed: "${message.trim().slice(0, 300)}"` : '',
      seen ? `${seen.method} ${seen.path} answered ${seen.status ?? 'nothing'}.` : '',
    ]
      .filter(Boolean)
      .join(' '),
    nextStep:
      'Sign in with the test account in a dev preview of the same commit, and fix what the app reports there.',
  };
}
