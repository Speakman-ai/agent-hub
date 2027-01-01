/**
 * Hands in an approved directory entry, in a browser of its own without any saved sign-in.
 * No model is involved: it fills in the fields the draft names in the form the draft names,
 * presses its button once, and writes down what the page then says. At a sign-in, a payment
 * or a CAPTCHA it stops before anything was sent, and the entry is left to the person.
 *
 * The draft was written by an agent that reads the open web, so it only says where to look.
 * What a field is for, and whether the button hands the form in, is read from the page
 * (`outreach-fields.ts`). A press of the button proves nothing either: the entry counts as
 * handed in once the site took it (`outreach-submission.ts`).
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
import { fieldRefusal } from './outreach-fields.js';
import { hostOfUrl, socialPlatformOf } from './outreach-platforms.js';
import { FORBIDDEN_BUTTON } from './outreach-rules.js';
import {
  doubtAbout,
  isSubmission,
  refusalOf,
  type PageAfter,
  type PageRequest,
  type SentControl,
} from './outreach-submission.js';
import { OUTREACH_FORM_PLACEHOLDERS, type OutreachForm } from '../shared/utils/outreach.js';

export type DirectoryOutcome =
  | { submitted: true; result: string }
  /** `sure`: nothing was handed in. Otherwise nobody knows, and it must not be tried again. */
  | {
      submitted: false;
      sure: boolean;
      reason: string;
      /** No browser could be started, which can be otherwise in a while. */
      again?: true;
    };

export interface DirectoryEntry {
  id: string;
  url: string;
  form: OutreachForm;
  contact: { email: string; name: string };
  /** Asked right before the button is pressed: why it may not be any more, or null. */
  stop?: () => string | null;
}

interface PageField {
  selector: string;
  tag: string;
  type?: string;
  role?: string;
  label?: string;
  checked?: boolean;
}

/** One field as the page has it. */
interface ProbedField {
  inside: boolean;
  type: string;
  autocomplete: string;
  names: string[];
  labels: string[];
  /** What the browser sends of it as it is now. */
  sends: SentControl;
  /** What it holds: for a tick box whether it is ticked, for a list its value and its text. */
  holds: string[];
}
/** What the page says about the form the button is in. Runs in the page. */
interface FormProbe {
  form: boolean;
  /** The button hands this form in when it is pressed. */
  submits: boolean;
  action: string;
  password: boolean;
  payment: boolean;
  captcha: boolean;
  valid: boolean;
  /** Fields that have to be filled in and are not in the draft. */
  missing: string[];
  fields: ProbedField[];
}
const FIND = `const find = (sel) => {
    const m = /^([a-z]+) >> nth=(\\d+)$/.exec(sel);
    try { return m ? document.querySelectorAll(m[1])[Number(m[2])] || null : document.querySelector(sel); }
    catch (e) { return null; }
  };`;
const PROBE = `(function(submit, fields){
  ${FIND}
  const button = find(submit);
  const form = button && (button.form || button.closest('form'));
  const has = (root, sel) => !!root && !!root.querySelector(sel);
  const texts = (els) => [...els].map((el) => (el && el.textContent || '').slice(0, 300));
  const byIds = (el, a) => (el.getAttribute(a) || '').split(/\\s+/).map((id) => id && document.getElementById(id)).filter(Boolean);
  const labelsOf = (el) => [
    ...texts([...(el.labels || []), ...byIds(el, 'aria-labelledby')]),
    ...['aria-label', 'placeholder', 'title'].map((a) => el.getAttribute(a) || ''),
  ];
  const listed = fields.map(find);
  const covered = (el) => listed.includes(el) || (el.type === 'radio' && listed.some((l) => l && l.type === 'radio' && l.name === el.name));
  const method = form ? (button.getAttribute('formmethod') || form.getAttribute('method') || 'get').toUpperCase() : '';
  return {
    form: !!form,
    submits: !!form && button.form === form && !button.disabled && method !== 'DIALOG'
      && (button.tagName === 'BUTTON' ? button.type === 'submit' : button.tagName === 'INPUT' && /^(?:submit|image)$/.test(button.type)),
    action: form ? new URL((button.getAttribute('formaction') || form.getAttribute('action') || location.href), location.href).href : '',
    password: has(form, 'input[type=password]'),
    payment: has(document, 'iframe[src*="stripe.com"],iframe[src*="paypal.com"],iframe[src*="paddle.com"],script[src*="js.stripe.com"],script[src*="paypal.com/sdk"],input[autocomplete^="cc-"],input[name*="cardnumber" i]'),
    captcha: has(document, 'iframe[src*="captcha" i],script[src*="captcha" i],script[src*="challenges.cloudflare.com"],iframe[src*="challenges.cloudflare.com"],iframe[src*="arkoselabs"],[class*="captcha" i],[id*="captcha" i],[name*="captcha" i],.cf-turnstile,[name="cf-turnstile-response"]'),
    valid: form ? form.checkValidity() : false,
    missing: !form ? [] : [...form.elements]
      .filter((el) => (el.required || el.getAttribute('aria-required') === 'true') && !covered(el))
      .map((el) => (labelsOf(el).find((t) => t.trim()) || el.name || el.id || 'a field without a name').replace(/\\s+/g, ' ').trim().slice(0, 80)),
    fields: listed.map((el) => {
      if (!el) return { inside: false, type: '', autocomplete: '', names: [], labels: [], holds: [], sends: { name: '', sent: [], unsent: [], box: false } };
      const labels = labelsOf(el);
      const group = el.closest('fieldset');
      const box = /^(?:checkbox|radio)$/.test(el.type);
      const chosen = el.tagName === 'SELECT' ? [...el.selectedOptions].map((o) => o.value) : box && !el.checked ? [] : [String(el.value || '')];
      const option = el.tagName === 'SELECT' ? el.options[el.selectedIndex] : null;
      return {
        inside: !!form && el.form === form && !el.disabled,
        type: String(el.type || ''),
        autocomplete: el.getAttribute('autocomplete') || '',
        names: [
          ...labels,
          ...['name', 'id', 'inputmode'].map((a) => el.getAttribute(a) || ''),
          ...texts(group ? group.querySelectorAll(':scope > legend') : []),
        ],
        labels,
        sends: { name: el.getAttribute('name') || '', sent: chosen, unsent: box && !el.checked ? [el.value] : [], box },
        holds: box ? [String(el.checked)]
          : option ? [option.value, option.label, option.textContent || ''] : [String(el.value || '')],
      };
    }),
  };
})`;

/** What the page shows after the button was pressed. */
const AFTER = `(function(submit, fields, values){
  ${FIND}
  const seen = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); const st = getComputedStyle(el); return r.width > 0 && r.height > 0 && st.visibility !== 'hidden'; };
  const at = fields.map(find);
  const still = at.map((el, i) => seen(el) && !!values[i] && el.value === values[i]);
  return {
    form: seen(find(submit)) && at.some(seen),
    filled: still.some(Boolean),
    invalid: [...document.querySelectorAll('[aria-invalid="true"]')].filter(seen).length,
    text: document.body ? document.body.innerText || '' : '',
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
async function hostsAskedByPages(
  host: BrowserSession,
  onRequest: (request: PageRequest) => void,
): Promise<Set<string>> {
  const asked = new Set<string>();
  const note = (url: string): void => {
    if (URL.canParse(url)) asked.add(new URL(url).hostname.toLowerCase());
  };
  const context = host.context as {
    on: (event: 'request', heard: (request: PageRequest) => void) => unknown;
    newCDPSession: (page: unknown) => Promise<{
      on: (event: string, heard: (params: { url: string }) => void) => unknown;
      send: (method: string) => Promise<unknown>;
    }>;
  };
  context.on('request', (request) => {
    note(request.url());
    onRequest(request);
  });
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
/** How long a page may take until it sends the entry, and its site until it answers. */
const SENDS_WITHIN_MS = 5_000;
const ANSWERS_WITHIN_MS = 20_000;
/** For what a script shows once it has the answer. */
const SETTLES_MS = 700;
const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

const sameText = (a: string, b: string): boolean =>
  a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim();

let before: Promise<unknown> = Promise.resolve();
/** One at a time, since the Hub runs few browsers and sessions need them too. */
export function submitDirectoryEntry(
  entry: DirectoryEntry,
  policy: BrowserNavigationPolicyOpts = {},
): Promise<DirectoryOutcome> {
  const turn = before.then(() => submitOne(entry, policy));
  before = turn;
  return turn;
}

async function submitOne(
  entry: DirectoryEntry,
  policy: BrowserNavigationPolicyOpts,
): Promise<DirectoryOutcome> {
  const stop = (reason: string): DirectoryOutcome => ({ submitted: false, sure: true, reason });
  const own = (url: string): boolean =>
    sameSite(url, entry.url) &&
    !socialPlatformOf(url) &&
    validateBrowserNavigationUrl(url, policy).ok;
  if (!own(entry.url)) return stop('The address of the form may not be opened.');

  const id = `outreach-${entry.id}`;
  let pressed = false;
  let started = false;
  /** What the proxy refused once the button was pressed. */
  const refusedSince = new Set<string>();
  const requestsSince: PageRequest[] = [];
  const unsure = (reason: string): DirectoryOutcome => ({ submitted: false, sure: false, reason });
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
    started = true;
    const asked = await hostsAskedByPages(
      host,
      (request) => void (pressed && requestsSince.push(request)),
    );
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
    const run = (script: string, ...args: unknown[]): Promise<unknown> =>
      getActivePage(host).evaluate(`${script}(${args.map((a) => JSON.stringify(a)).join(',')})`);
    const selectors = fields.map((f) => f.selector);
    const probe = async () => (await run(PROBE, submit, selectors)) as FormProbe;
    const problemOf = (p: FormProbe): string | null => {
      if (!p.form) return 'The page has no form that Agent Hub can hand in.';
      if (p.password) return 'The directory wants an account or a sign-in first.';
      if (p.payment) return 'The directory wants a payment.';
      if (p.captcha) return 'The form has a CAPTCHA, which only a person may solve.';
      if (!p.submits) return 'The button the draft names does not hand in the form.';
      if (!own(p.action)) return 'The form sends its entries to another site.';
      const gone = p.fields.findIndex((f) => !f.inside);
      if (gone !== -1) return `The field "${fields[gone]!.label}" is not in the form any more.`;
      for (const [i, field] of p.fields.entries()) {
        const refused = fieldRefusal(field, fields[i]!.label);
        if (refused) return refused;
      }
      if (p.missing.length > 0) {
        return `The form wants something that the entry does not have: ${p.missing.slice(0, 5).join(', ')}.`;
      }
      return null;
    };

    const written: string[] = [];
    for (const field of fields) {
      // Each time, because filling in one field can change the next.
      const problem = problemOf(await probe());
      if (problem) return stop(problem);
      const on = known.get(field.selector);
      if (!on) return stop(`The field "${field.label}" is not on the page any more.`);
      const value = field.value
        .replaceAll(OUTREACH_FORM_PLACEHOLDERS.email, entry.contact.email)
        .replaceAll(OUTREACH_FORM_PLACEHOLDERS.name, entry.contact.name);
      const ticks = on.type === 'checkbox' || on.type === 'radio';
      const ticked = /^(?:true|yes|on|1)$/i.test(value);
      const done = ticks
        ? ticked === !!on.checked
          ? { ok: true }
          : await browserClick(host, field.selector)
        : on.tag === 'select'
          ? await browserSelect(host, field.selector, value)
          : await browserType(host, field.selector, value);
      if (!done.ok) return stop(`The field "${field.label}" could not be filled in.`);
      written.push(ticks ? String(ticked) : value);
    }
    // Filling it in can bring up more of the form.
    const filled = await probe();
    const after = problemOf(filled);
    if (after) return stop(after);
    const other = filled.fields.findIndex((f, i) => !f.holds.some((h) => sameText(h, written[i]!)));
    if (other !== -1) {
      return stop(`The field "${fields[other]!.label}" did not take what the entry says.`);
    }
    if (!filled.valid) return stop('The form does not accept what the entry says.');
    const textBefore = ((await run(AFTER, submit, [], [])) as PageAfter).text;

    const texts = written.map((value, i) =>
      /^(?:checkbox|radio|select-.+)$/.test(filled.fields[i]!.type) ? '' : value,
    );
    const sent = filled.fields.map((f) => f.sends);
    const submissions = (): PageRequest[] => requestsSince.filter((r) => isSubmission(r, sent));
    const stopped = entry.stop?.();
    if (stopped) return stop(stopped);

    pressed = true;
    const clicked = await browserClick(host, submit);
    if (!clicked.ok) throw new Error(clicked.error);
    for (let waited = 0; waited < SENDS_WITHIN_MS && submissions().length === 0; waited += 100) {
      await pause(100);
    }
    const refusals: Array<string | null> = [];
    for (const request of submissions()) refusals.push(await refusalOf(request, ANSWERS_WITHIN_MS));
    await getActivePage(host)
      .waitForLoadState?.('networkidle', { timeout: 10_000 })
      .catch(() => {});
    await pause(SETTLES_MS);

    const elsewhere = [...refusedSince].filter((hostname) => asked.has(hostname));
    if (elsewhere.length > 0) {
      const where = elsewhere.slice(0, 3).join(', ');
      return unsure(
        `When the button was pressed the page tried to reach ${where}, which Agent Hub refused.`,
      );
    }
    const end = (await run(AFTER, submit, selectors, texts)) as PageAfter;
    if (refusals.length === 0) {
      const complaint = doubtAbout(end, textBefore, false);
      return unsure(
        `The button was pressed, and no entry was seen leaving the page.${complaint ? ` ${complaint}` : ''}`,
      );
    }
    const refused = refusals.find((reason) => reason !== null);
    const doubt =
      refused ??
      doubtAbout(
        end,
        textBefore,
        submissions().some((r) => r.isNavigationRequest()),
      );
    if (doubt) return unsure(doubt);
    const said = end.text.replace(/\s+/g, ' ').trim().slice(0, RESULT_MAX);
    return {
      submitted: true,
      result: said
        ? `Handed in. The page then said: ${said}`
        : 'Handed in. The page then showed nothing that could be read.',
    };
  } catch (err) {
    const why = err instanceof Error ? err.message.split('\n')[0] : String(err);
    return {
      ...{ submitted: false, sure: !pressed },
      reason: `The browser failed: ${why?.replace(/\.+$/, '')}.`,
      ...(!started && { again: true as const }),
    };
  } finally {
    await closeBrowserSession(id).catch(() => {});
  }
}
