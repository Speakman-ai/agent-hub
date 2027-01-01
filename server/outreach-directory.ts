/**
 * Hands in an approved directory entry, in a browser of its own without any saved sign-in.
 * No model is involved: it fills in the fields the draft names in the form the draft names,
 * presses its button once, and writes down what the page then says. At a sign-in, a payment
 * or a CAPTCHA it stops before anything was sent, and the entry is left to the person.
 *
 * The browser reaches the site of the directory and nothing else, from its first request on
 * (`BrowserConfinement`). So no script of the page can take the owner's name and address
 * elsewhere. What a page loads from other sites is missing; a form that needs it is left to
 * the person.
 */
import { getDomain } from 'tldts';
import {
  DEFAULT_CHROMIUM_ARGS,
  closeBrowserSession,
  launchBrowserSession,
  type BrowserSession,
} from './browser.js';
import {
  browserClick,
  browserNavigate,
  browserReadPage,
  browserSelect,
  browserType,
  currentPageUrlOf,
  getActivePage,
} from './browser-tools.js';
import {
  validateBrowserNavigationUrl,
  type BrowserNavigationPolicyOpts,
} from './browser-navigation-url.js';
import { FORBIDDEN_BUTTON, isForbiddenField } from './outreach-rules.js';
import { hostOfUrl, socialPlatformOf } from './outreach-platforms.js';
import { OUTREACH_FORM_PLACEHOLDERS, type OutreachForm } from '../shared/utils/outreach.js';

export type DirectoryOutcome =
  | { submitted: true; result: string }
  /** `sure`: nothing was handed in. */
  | { submitted: false; sure: boolean; reason: string };

export interface DirectoryEntry {
  id: string;
  url: string;
  form: OutreachForm;
  contact: { email: string; name: string };
}

interface PageField {
  selector: string;
  tag: string;
  type?: string;
  role?: string;
  label?: string;
  checked?: boolean;
}

/** What the page says about the form the button is in. Runs in the page. */
interface FormProbe {
  form: boolean;
  action: string;
  password: boolean;
  payment: boolean;
  captcha: boolean;
  valid: boolean;
  outside: string[];
  /** What the page itself calls each field: type, labels and names. */
  names: string[][];
}
const PROBE = `(function(submit, fields){
  const find = (sel) => {
    const m = /^([a-z]+) >> nth=(\\d+)$/.exec(sel);
    try { return m ? document.querySelectorAll(m[1])[Number(m[2])] || null : document.querySelector(sel); }
    catch (e) { return null; }
  };
  const button = find(submit);
  const form = button && button.closest('form');
  const has = (root, sel) => !!root && !!root.querySelector(sel);
  return {
    form: !!form,
    action: form ? new URL((button.getAttribute('formaction') || form.getAttribute('action') || location.href), location.href).href : '',
    password: has(form, 'input[type=password]'),
    payment: has(document, 'iframe[src*="stripe.com"],iframe[src*="paypal.com"],iframe[src*="paddle.com"],script[src*="js.stripe.com"],script[src*="paypal.com/sdk"],input[autocomplete^="cc-"],input[name*="cardnumber" i]'),
    captcha: has(document, 'iframe[src*="captcha" i],script[src*="captcha" i],script[src*="challenges.cloudflare.com"],iframe[src*="challenges.cloudflare.com"],iframe[src*="arkoselabs"],[class*="captcha" i],[id*="captcha" i],[name*="captcha" i],.cf-turnstile,[name="cf-turnstile-response"]'),
    valid: form ? form.checkValidity() : false,
    outside: fields.filter((sel) => { const el = find(sel); return !el || !form || el.form !== form && !form.contains(el); }),
    names: fields.map((sel) => {
      const el = find(sel);
      if (!el) return [];
      const by = (el.getAttribute('aria-labelledby') || '').split(/\\s+/).map((id) => id && document.getElementById(id)).filter(Boolean);
      return [
        ...['type', 'name', 'id', 'autocomplete', 'inputmode', 'placeholder', 'title', 'aria-label'].map((a) => el.getAttribute(a) || ''),
        ...[...(el.labels || []), ...by].map((l) => l.textContent || ''),
      ];
    }),
  };
})`;

/** Pages of two people on one host for everybody, such as github.io, are two sites. */
const siteOf = (host: string): string | null => getDomain(host, { allowPrivateDomains: true });
const sameSite = (a: string, b: string): boolean => {
  const [x, y] = [hostOfUrl(a), hostOfUrl(b)];
  return !!x && !!y && (x === y || (siteOf(x) !== null && siteOf(x) === siteOf(y)));
};

/**
 * The hosts the pages of a browser ask for. Chromium also calls services of its own, for
 * autofill and the like. The proxy refuses those as well, but they say nothing of the page.
 */
async function hostsAskedByPages(host: BrowserSession): Promise<Set<string>> {
  const asked = new Set<string>();
  const note = (url: string): void => {
    if (URL.canParse(url)) asked.add(new URL(url).hostname.toLowerCase());
  };
  const context = host.context as {
    on: (event: 'request', heard: (request: { url: () => string }) => void) => unknown;
    newCDPSession: (page: unknown) => Promise<{
      on: (event: string, heard: (params: { url: string }) => void) => unknown;
      send: (method: string) => Promise<unknown>;
    }>;
  };
  context.on('request', (request) => note(request.url()));
  // Playwright tells of a WebSocket only once it is through the proxy.
  const cdp = await context.newCDPSession(host.page);
  cdp.on('Network.webSocketCreated', ({ url }) => note(url));
  await cdp.send('Network.enable');
  return asked;
}

/** Ways out of Chromium that do not go through its proxy: WebRTC and its own DNS lookups. */
const PROXY_ONLY_ARGS = [
  '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
  '--dns-prefetch-disable',
  '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1',
];

const RESULT_MAX = 600;

export async function submitDirectoryEntry(
  entry: DirectoryEntry,
  policy: BrowserNavigationPolicyOpts = {},
): Promise<DirectoryOutcome> {
  const stop = (reason: string): DirectoryOutcome => ({ submitted: false, sure: true, reason });
  const own = (url: string): boolean =>
    sameSite(url, entry.url) &&
    !socialPlatformOf(url) &&
    validateBrowserNavigationUrl(url, policy).ok;
  if (!own(entry.url)) return stop('The address of the form may not be opened.');

  const id = `outreach-${entry.id}`;
  let pressed = false;
  /** What the proxy refused once the button was pressed. */
  const refusedSince = new Set<string>();
  try {
    const host = await launchBrowserSession({
      ...{ id, screen: null, args: [...DEFAULT_CHROMIUM_ARGS, ...PROXY_ONLY_ARGS] },
      hubGuard: {
        allowedOrigin: () => policy.allowOrigins?.[0] ?? '',
        confine: {
          allows: own,
          onRefused: (hostname) => void (pressed && refusedSince.add(hostname)),
        },
      },
    });
    const asked = await hostsAskedByPages(host);
    const opened = await browserNavigate(host, entry.url, undefined, policy);
    if (!opened.ok) return stop(`The form could not be opened: ${opened.error}`);
    const here = () => currentPageUrlOf(host) ?? '';
    if (!own(here())) return stop('The address of the form leads to another site.');

    const page = await browserReadPage(host);
    if (!page.ok) return stop(`The form could not be read: ${page.error}`);
    const known = new Map(
      ((page.data as { fields?: PageField[] }).fields ?? []).map((f) => [f.selector, f]),
    );
    const { fields, submit } = entry.form;
    const button = known.get(submit);
    if (!button) return stop('The button of the form is not on the page any more.');
    if (FORBIDDEN_BUTTON.test(button.label ?? '')) {
      return stop(`The button "${button.label}" does something else than hand in an entry.`);
    }
    const probe = async (): Promise<FormProbe> => {
      const args = [submit, fields.map((f) => f.selector)].map((a) => JSON.stringify(a));
      return (await getActivePage(host).evaluate(`${PROBE}(${args.join(',')})`)) as FormProbe;
    };
    const problemOf = (p: FormProbe): string | null => {
      if (!p.form) return 'The page has no form that Agent Hub can hand in.';
      if (p.password) return 'The directory wants an account or a sign-in first.';
      if (p.payment) return 'The directory wants a payment.';
      if (p.captcha) return 'The form has a CAPTCHA, which only a person may solve.';
      if (!own(p.action)) return 'The form sends its entries to another site.';
      if (p.outside.length > 0) return 'A field of the entry is not in the form any more.';
      // The draft can call a field something else than the page does.
      const wrong = p.names.findIndex(isForbiddenField);
      if (wrong !== -1) {
        return `The page wants an account, a payment or a phone number in the field the draft calls "${fields[wrong]!.label}".`;
      }
      return null;
    };
    const before = problemOf(await probe());
    if (before) return stop(before);

    for (const field of fields) {
      const on = known.get(field.selector);
      if (!on) return stop(`The field "${field.label}" is not on the page any more.`);
      if (on.type === 'password' || on.type === 'file') {
        return stop(`The field "${field.label}" is not one Agent Hub fills in.`);
      }
      const value = field.value
        .replaceAll(OUTREACH_FORM_PLACEHOLDERS.email, entry.contact.email)
        .replaceAll(OUTREACH_FORM_PLACEHOLDERS.name, entry.contact.name);
      const ticks = on.type === 'checkbox' || on.type === 'radio';
      const done = ticks
        ? /^(?:true|yes|on|1)$/i.test(value) === !!on.checked
          ? { ok: true }
          : await browserClick(host, field.selector)
        : on.tag === 'select'
          ? await browserSelect(host, field.selector, value)
          : await browserType(host, field.selector, value);
      if (!done.ok) return stop(`The field "${field.label}" could not be filled in.`);
    }
    // Filling it in can bring up more of the form.
    const filled = await probe();
    const after = problemOf(filled);
    if (after) return stop(after);
    if (!filled.valid) return stop('The form wants something that the entry does not have.');

    pressed = true;
    const clicked = await browserClick(host, submit);
    if (!clicked.ok) throw new Error(clicked.error);
    await getActivePage(host)
      .waitForLoadState?.('networkidle', { timeout: 10_000 })
      .catch(() => {});
    const elsewhere = [...refusedSince].filter((hostname) => asked.has(hostname));
    if (elsewhere.length > 0) {
      const where = elsewhere.slice(0, 3).join(', ');
      return {
        ...{ submitted: false, sure: false },
        reason: `When the button was pressed the page tried to reach ${where}, which Agent Hub refused. So the entry may not have arrived.`,
      };
    }
    const end = await browserReadPage(host);
    const text = String((end.data as { text?: string } | undefined)?.text ?? '');
    const said = text.replace(/\s+/g, ' ').trim().slice(0, RESULT_MAX);
    return {
      submitted: true,
      result: said
        ? `Handed in. The page then said: ${said}`
        : 'Handed in. The page then showed nothing that could be read.',
    };
  } catch (err) {
    const why = err instanceof Error ? err.message.split('\n')[0] : String(err);
    return { submitted: false, sure: !pressed, reason: `The browser failed: ${why}` };
  } finally {
    await closeBrowserSession(id).catch(() => {});
  }
}
