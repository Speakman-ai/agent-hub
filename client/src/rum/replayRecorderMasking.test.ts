/**
 * The recorder the replay setup copies into an app (`rum-setup` skill), fed by the real
 * rrweb: what the head of that file says is masked or never recorded does not leave it.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { eventWithTime } from '@rrweb/types';
import { record } from 'rrweb';
import ts from 'typescript';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

const FILE = path.resolve(
  process.cwd(),
  '../server/default-skills/rum-setup/references/replay-recorder.ts',
);
type Clean = <T>(event: T) => T;
let createEventCleaner: () => Clean;
let stop: (() => void) | undefined;
let raw: eventWithTime[];
let sent: eventWithTime[];

beforeAll(async () => {
  // Vite loads no file from outside the client, so do what the build of an app does.
  const js = ts.transpile(readFileSync(FILE, 'utf8'), {
    module: ts.ModuleKind.ESNext,
    target: ts.ScriptTarget.ES2022,
  });
  const url = `data:text/javascript,${encodeURIComponent(js)}`;
  ({ createEventCleaner } = await import(/* @vite-ignore */ url));
});
beforeEach(() => {
  raw = [];
  sent = [];
});
afterEach(() => {
  stop?.();
  document.head.innerHTML = '';
  document.body.innerHTML = '';
});

const start = () => {
  const clean = createEventCleaner();
  stop = record({
    emit: (event) => {
      // As it was when rrweb handed it out.
      raw.push(structuredClone(event));
      sent.push(clean(event));
      expect(event).toEqual(raw.at(-1));
    },
    maskAllInputs: true,
    maskTextSelector: '*',
  });
};
const changes = (events: eventWithTime[]) => events.filter((e) => e.type === 3);
const has = (events: unknown, text: string) => JSON.stringify(events).includes(text);

/** Everything that must not be seen says so, with a word of its own. */
const TYPES = [
  ...['hidden', 'button', 'submit', 'reset', 'checkbox', 'radio', 'image', 'text', 'email'],
  ...['password', 'search', 'tel', 'url', 'made-up'],
];
const PLACES: Record<string, string> = {
  ...Object.fromEntries(
    TYPES.map((type) => [`VALUE-${type}`, `<input type="${type}" value="VALUE-${type}">`]),
  ),
  BUTTON: '<button value="BUTTON">x</button>',
  OPTION: '<select><option value="OPTION" label="LABEL-A">x</option></select>',
  AREA: '<textarea>AREA</textarea>',
  DATA: '<data value="DATA">x</data>',
  ARIA: '<i aria-label="ARIA"></i>',
  TITLE: '<i title="TITLE"></i>',
  ALT: '<img alt="ALT">',
  HOLDER: '<input placeholder="HOLDER">',
  EMAIL: '<i data-email="EMAIL"></i>',
  META: '<meta name="csrf-token" content="META">',
  SRCDOC: '<iframe srcdoc="<p>SRCDOC</p>"></iframe>',
  COMMENT: '<!-- COMMENT -->',
  TEXT: '<p>TEXT</p>',
};
const ALL = Object.values(PLACES).join('');
const WORDS = Object.keys(PLACES);
/** Of these rrweb leaves so many as they are, or this test would show nothing. */
const LEFT_BY_RRWEB = [
  ...['VALUE-hidden', 'VALUE-button', 'VALUE-submit', 'VALUE-reset', 'VALUE-checkbox'],
  ...['VALUE-radio', 'BUTTON', 'ARIA', 'TITLE', 'ALT', 'HOLDER', 'EMAIL', 'META', 'COMMENT'],
];
const inShadowOf = (host: Element, html: string) => {
  host.attachShadow({ mode: 'open' }).innerHTML = html;
};
const expectMasked = (words: string[]) => {
  expect(words.filter((word) => has(sent, word))).toEqual([]);
  expect(sent).toHaveLength(raw.length);
  expect(has(sent, 'not-recorded')).toBe(false);
};

it('masks a full snapshot, in frames and shadow roots at any depth', async () => {
  document.body.innerHTML = `${ALL}<x-host></x-host><iframe id="frame"></iframe>`;
  const host = document.querySelector('x-host')!;
  inShadowOf(host, `SHADOW-A${ALL}<x-inner></x-inner>`);
  inShadowOf(host.shadowRoot!.querySelector('x-inner')!, `SHADOW-B${ALL}`);
  start();
  const page = document.querySelector<HTMLIFrameElement>('#frame')!.contentDocument!;
  page.body.innerHTML = `${ALL}<x-host></x-host>`;
  inShadowOf(page.querySelector('x-host')!, `SHADOW-C${ALL}`);
  await vi.waitFor(() => expect(has(changes(raw), 'VALUE-hidden')).toBe(true));
  const snapshot = raw.filter((e) => e.type === 2);
  // Text in a shadow root is masked here by rrweb itself, but not when it is added later.
  for (const word of LEFT_BY_RRWEB) {
    expect(has(snapshot, word), word).toBe(true);
  }
  expectMasked([...WORDS, 'SHADOW']);
  // What the page looks like is still there.
  expect(has(sent, '"type":"hidden","value":"************"')).toBe(true);
  expect(has(sent, '"textContent":"****"')).toBe(true);
  for (const events of [snapshot, changes(sent)]) {
    expect(has(events, '"textContent":"********"')).toBe(true);
  }
});

it('masks added nodes', async () => {
  document.body.innerHTML = '<main></main><x-host></x-host>';
  const host = document.querySelector('x-host')!;
  inShadowOf(host, '<i></i>');
  start();
  document.querySelector('main')!.innerHTML = ALL;
  host.shadowRoot!.append('SHADOW-A', document.createComment('COMMENT-A'));
  const inner = document.createElement('x-inner');
  inShadowOf(inner, `SHADOW-B${ALL}`);
  host.shadowRoot!.append(inner);
  await vi.waitFor(() => {
    for (const word of [...LEFT_BY_RRWEB, 'SHADOW-A', 'SHADOW-B', 'COMMENT-A']) {
      expect(has(changes(raw), word), word).toBe(true);
    }
  });
  expectMasked([...WORDS, 'SHADOW']);
});

it('masks changed attributes and text', async () => {
  document.body.innerHTML =
    TYPES.map((type) => `<input type="${type}">`).join('') +
    '<button></button><li></li><img><x-host></x-host><!-- a -->';
  const host = document.querySelector('x-host')!;
  inShadowOf(host, 'a');
  start();
  document.querySelectorAll('input').forEach((input) => {
    input.setAttribute('value', `VALUE-${input.getAttribute('type')}`);
  });
  document.querySelector('button')!.setAttribute('value', 'BUTTON');
  for (const name of ['title', 'aria-label', 'alt', 'placeholder', 'data-email', 'srcdoc']) {
    document.querySelector('img')!.setAttribute(name, `CHANGED-${name}`);
  }
  host.shadowRoot!.firstChild!.textContent = 'SHADOW';
  document.body.lastChild!.textContent = 'COMMENT';
  await vi.waitFor(() => {
    for (const word of ['VALUE-hidden', 'BUTTON', 'CHANGED-title', 'SHADOW']) {
      expect(has(changes(raw), word), word).toBe(true);
    }
  });
  expectMasked(['VALUE-', 'BUTTON', 'CHANGED', 'SHADOW', 'COMMENT']);
});

it('masks what a script or a visitor puts into an input, and keeps what is checked', async () => {
  document.body.innerHTML =
    TYPES.map((type) => `<input type="${type}" name="a">`).join('') + '<textarea></textarea>';
  start();
  document.querySelectorAll('input').forEach((input) => {
    input.value = `VALUE-${input.getAttribute('type')}`;
  });
  document.querySelector('textarea')!.value = 'AREA';
  document.querySelector<HTMLInputElement>('[type=radio]')!.click();
  document.querySelector<HTMLInputElement>('[type=checkbox]')!.click();
  const inputs = (events: eventWithTime[]) =>
    changes(events).filter((e) => 'source' in e.data && e.data.source === 5);
  await vi.waitFor(() => {
    for (const type of ['hidden', 'radio', 'checkbox']) {
      expect(has(inputs(raw), `VALUE-${type}`), type).toBe(true);
    }
    expect(has(inputs(raw), '"isChecked":true')).toBe(true);
  });
  expectMasked(['VALUE-', 'AREA']);
  const checked = (events: eventWithTime[]) =>
    inputs(events).map((e) => 'isChecked' in e.data && e.data.isChecked);
  expect(checked(sent)).toEqual(checked(raw));
});

it('keeps styles, also those added to an element that was there before', async () => {
  document.head.innerHTML = '<style>.first { color: red }</style>';
  document.body.innerHTML = '<x-host></x-host>';
  inShadowOf(document.querySelector('x-host')!, '<style>.shadow { color: red }</style>');
  start();
  document.querySelector('style')!.append('.second { color: red }');
  const added = document.createElement('style');
  added.append('.third { color: red }');
  document.head.append(added);
  await vi.waitFor(() => expect(has(raw, '.third')).toBe(true));
  for (const name of ['.first', '.shadow', '.second', '.third']) {
    expect(has(raw, name), name).toBe(true);
    expect(has(sent, name), name).toBe(true);
  }
});
