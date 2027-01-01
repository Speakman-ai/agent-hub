/**
 * What is known of a form after its button was pressed. An entry counts as handed in only
 * when a request with it left the page, the site took that request, and the page does not say
 * otherwise. Everything else is uncertain, with what was seen, for a person to look at.
 */

/** What is used of a request of Playwright. */
export interface PageRequest {
  url: () => string;
  method: () => string;
  postData: () => string | null;
  resourceType: () => string;
  isNavigationRequest: () => boolean;
  redirectedFrom: () => PageRequest | null;
  redirectedTo: () => PageRequest | null;
  response: () => Promise<{ status: () => number; json: () => Promise<unknown> } | null>;
}

/** One control as the browser would send it once it was filled in. */
export interface SentControl {
  /** Empty: the browser leaves it out. */
  name: string;
  /** What has to be in the request: the text, the chosen options, the value of a ticked box. */
  sent: readonly string[];
  /** What must not be: the value of a box the entry leaves empty. */
  unsent: readonly string[];
  /** A box, which a script can also send as true. */
  box: boolean;
}

type Pair = readonly [name: string, value: string];

/** Every value in a JSON body, under its own key and under its path as forms write it. */
function pairsInJson(value: unknown, path: readonly string[] = []): Pair[] {
  if (Array.isArray(value)) return value.flatMap((v) => pairsInJson(v, path));
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, v]) => pairsInJson(v, [...path, key]));
  }
  const [first, ...rest] = path;
  if (first === undefined || value === null) return [];
  const names = new Set([path.at(-1)!, first + rest.map((key) => `[${key}]`).join('')]);
  return [...names].map((name) => [name, String(value)] as const);
}

function pairsInParts(body: string): Pair[] {
  const boundary = body.slice(0, body.indexOf('\r\n'));
  return body.split(boundary).flatMap((part) => {
    const [, head = '', value = ''] = /^\r\n([\s\S]*?)\r\n\r\n([\s\S]*)\r\n$/.exec(part) ?? [];
    const name = /;\s*name="([^"]*)"/i.exec(head)?.[1];
    return name === undefined || /;\s*filename=/i.test(head) ? [] : [[name, value] as const];
  });
}

/** The names and values in the body of a request. Empty for a body of another form. */
export function pairsIn(body: string): Pair[] {
  if (/^\s*[[{]/.test(body)) {
    try {
      return pairsInJson(JSON.parse(body));
    } catch {
      return [];
    }
  }
  return body.startsWith('--') ? pairsInParts(body) : [...new URLSearchParams(body)];
}

const sameLines = (a: string, b: string): boolean =>
  a.replace(/\r\n?/g, '\n') === b.replace(/\r\n?/g, '\n');

/** Whether all that was filled in is there, under the names of its controls. */
function carries(pairs: readonly Pair[], controls: readonly SentControl[]): boolean {
  const has = ({ name, box }: SentControl, value: string): boolean =>
    pairs.some(([n, v]) => n === name && (sameLines(v, value) || (box && v === 'true')));
  return (
    controls.some((c) => c.sent.length > 0) &&
    controls.every(
      (c) =>
        (c.sent.length === 0 || !!c.name) &&
        c.sent.every((value) => has(c, value)) &&
        !c.unsent.some((value) => has(c, value)),
    )
  );
}

/** Whether this request carries the whole entry, and is not a count, a check or a picture. */
export function isSubmission(request: PageRequest, controls: readonly SentControl[]): boolean {
  if (request.redirectedFrom()) return false;
  const method = request.method().toUpperCase();
  if (method === 'GET') {
    return (
      request.isNavigationRequest() && carries([...new URL(request.url()).searchParams], controls)
    );
  }
  return (
    ['POST', 'PUT', 'PATCH'].includes(method) &&
    request.resourceType() !== 'ping' &&
    carries(pairsIn(request.postData() ?? ''), controls)
  );
}

/** What the page shows once it came to rest. */
export interface PageAfter {
  /** The form is there, and can be seen. */
  form: boolean;
  /** A field of it still has what was written into it. */
  filled: boolean;
  /** Visible fields it marks as wrong. */
  invalid: number;
  text: string;
}

const SAYS_NO =
  /\b(?:errors?|invalid|fail(?:ed|ure)?|not (?:been )?(?:accepted|saved|sent|submitted|valid|allowed|processed)|could ?n[o']t|cannot|can ?not|can['’]t|unable|rejected|declined|denied|blocked|try again|(?:is|are) required|must (?:be|have|enter)|went wrong|too many|already (?:exists|listed|submitted|taken)|fehler|ung[uü]ltig|erreur|no v[aá]lid[oa])\b/i;

const lines = (text: string): string[] =>
  text
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

/** The first line that was not there before and says that it did not work. */
export function complaintIn(before: string, after: string): string | null {
  const known = new Set(lines(before));
  return lines(after).find((line) => !known.has(line) && SAYS_NO.test(line)) ?? null;
}

/** An answer to a script that says no although its status says yes. */
function deniedBy(answer: unknown): boolean {
  if (!answer || typeof answer !== 'object') return false;
  const { ok, success, error, errors, status } = answer as Record<string, unknown>;
  const some = (v: unknown) => !!v && (typeof v !== 'object' || Object.keys(v).length > 0);
  return ok === false || success === false || some(error) || some(errors) || status === 'error';
}

const within = <T>(ms: number, work: Promise<T>): Promise<T | null> =>
  Promise.race([work, new Promise<null>((done) => setTimeout(() => done(null), ms).unref())]);

/** How the site answered one submission: null when it took it, and else what was seen. */
export async function refusalOf(request: PageRequest, waitMs: number): Promise<string | null> {
  let last = request;
  let answer = await within(
    waitMs,
    request.response().catch(() => null),
  );
  for (let next = last.redirectedTo(); answer && next; next = last.redirectedTo()) {
    last = next;
    answer = await within(
      waitMs,
      next.response().catch(() => null),
    );
  }
  if (!answer) return 'The site did not answer when the entry was handed in.';
  const status = answer.status();
  if (status < 200 || status >= 400) return `The site answered with an error (${status}).`;
  if (!request.isNavigationRequest()) {
    const said = await within(
      waitMs,
      answer.json().catch(() => null),
    );
    if (deniedBy(said)) return 'The site answered that it did not take the entry.';
  }
  return null;
}

/** Why the page does not prove that the entry arrived, or null. */
export function doubtAbout(
  after: PageAfter,
  textBefore: string,
  navigated: boolean,
): string | null {
  const complaint = complaintIn(textBefore, after.text);
  if (complaint) return `The page then said: "${complaint.slice(0, 200)}".`;
  if (after.invalid > 0) return 'The page then marked a field as wrong.';
  if (after.form && (navigated || after.filled)) {
    return 'The page then still showed the form and did not say that it took the entry.';
  }
  return null;
}
