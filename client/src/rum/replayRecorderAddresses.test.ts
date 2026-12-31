/**
 * The recorder the replay setup copies into an app (`rum-setup` skill), fed by the real
 * rrweb: no address in a recording may keep its query, fragment or password.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { eventWithTime } from '@rrweb/types';
import { record } from 'rrweb';
import ts from 'typescript';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';

const FILE = path.resolve(
  process.cwd(),
  '../server/default-skills/rum-setup/references/replay-recorder.ts',
);
let clean: <T>(event: T) => T;
let stop: (() => void) | undefined;

beforeAll(async () => {
  // Vite loads no file from outside the client, so do what the build of an app does.
  const js = ts.transpile(readFileSync(FILE, 'utf8'), {
    module: ts.ModuleKind.ESNext,
    target: ts.ScriptTarget.ES2022,
  });
  const url = `data:text/javascript,${encodeURIComponent(js)}`;
  const { createEventCleaner } = await import(/* @vite-ignore */ url);
  clean = createEventCleaner();
});
afterEach(() => {
  stop?.();
  document.head.innerHTML = '';
  document.body.innerHTML = '';
});

/** Every address below carries this. */
const S = 'SECRET';
const LINKS = `
  <a href="/reset?token=${S}">x</a>
  <a href="https://u:${S}@a.example/x#access_token=${S}" ping="/p?a=${S} /q?b=${S}">x</a>
  <img src="/i.png?sig=${S}" srcset="/i.png?sig=${S} 1x, /j.png?sig=${S} 2x">
  <form action="/go?t=${S}#${S}"><button formaction="/go?t=${S}">x</button></form>
  <video poster="/p.png?t=${S}"></video>
  <object data="/o?t=${S}"></object>
  <blockquote cite="/c?t=${S}" data-next="/n#${S}" title="see https://a.example/?${S} now"></blockquote>
  <svg><use xlink:href="/sprite.svg?t=${S}#icon"></use><use href="#icon"></use></svg>
  <div style="background: url('/bg.png?t=${S}')"></div>
  <div style="background:u\\72l(/image?token=${S})"></div>
  <div style="background:\\55 RL('/image\\3f token=${S}')"></div>
  <div style="--next:/reset#${S}" data-props='{"next":"/reset\\u0023${S}"}' onclick="go('/x?${S}')"></div>
  <div style="--next: reset#${S} fallback;"></div>
  <div style="--next: reset\\23 ${S} fallback;" title="see https://a.example/i? &token=${S}"></div>
  <!-- https://a.example/?t=${S} -->`;

/** An address inside of an embedded image, which shows only once it is decoded. */
const SVG = `<svg xmlns="http://www.w3.org/2000/svg"><image href="https://a.example/i?token=${S}"/></svg>`;
const SPACED = SVG.replace('?', '? &amp;');
const IMAGES = [
  `data:image/svg+xml,${encodeURIComponent(SVG)}`,
  `data:image/svg+xml;base64,${btoa(SVG)}`,
  `data:image/svg+xml,${encodeURIComponent(SPACED)}`,
  `data:image/svg+xml;base64,${btoa(SPACED)}`,
];

it('drops embedded images with an address, in a snapshot and in a change', async () => {
  document.body.innerHTML = IMAGES.map((src) => `<img src="${src}">`).join('') + '<p></p>';
  const { raw, sent } = start();
  document.querySelectorAll('img').forEach((img, n) => (img.src = IMAGES[(n + 1) % 4]!));
  await vi.waitFor(() => expect(raw.some((e) => e.type === 3)).toBe(true));
  const embedded = (events: unknown) => JSON.stringify(events).split('data:image').length - 1;
  expect(embedded(raw)).toBe(8);
  expect(embedded(sent)).toBe(0);
  expect(JSON.stringify(sent).split('"src":"data:,"')).toHaveLength(9);
});

const start = () => {
  const raw: eventWithTime[] = [];
  const sent: eventWithTime[] = [];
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
  return { raw, sent };
};
const count = (events: unknown) => JSON.stringify(events).split(S).length - 1;

it('cleans a full snapshot at any depth, frames and shadow roots included', async () => {
  document.head.innerHTML =
    `<meta http-equiv="refresh" content="900; url=/next?t=${S}">` +
    `<link rel="preload" as="image" href="/l.png?t=${S}" imagesrcset="/l.png?t=${S} 1x">` +
    `<style>.a { background: url("/s.png?t=${S}"); color: #fff }</style>`;
  document.body.innerHTML = `<main><div>${LINKS}</div><p id="host"></p><iframe></iframe></main>`;
  document.getElementById('host')!.attachShadow({ mode: 'open' }).innerHTML = LINKS;
  const { raw, sent } = start();
  document.querySelector('iframe')!.contentDocument!.body.innerHTML = LINKS;
  // The document of a frame arrives in a mutation of its own.
  await vi.waitFor(() =>
    expect(raw.some((e) => e.type === 3 && 'isAttachIframe' in e.data)).toBe(true),
  );
  const [before, after] = [raw, sent].map((all) => all.find((e) => e.type === 2));
  expect(count(before)).toBeGreaterThan(30);
  expect(count(after)).toBe(0);
  const page = JSON.stringify(after);
  expect(page).toContain('"/go"');
  expect(page).toMatch(/\/reset"/);
  expect(page).toContain('"href":"#icon"');
  expect(page).toContain('/s.png');
  expect(page).toMatch(/#fff|rgb\(255, 255, 255\)/);
  expect(count(raw.filter((e) => e.type === 3))).toBeGreaterThan(0);
  expect(count(sent)).toBe(0);
});

it('reads a poster as browsers do, with a line break before the colon', async () => {
  const poster = `data\n:image/svg+xml;base64,${btoa(SVG)}`;
  document.body.innerHTML = '<video></video><video></video>';
  const [first, second] = document.querySelectorAll('video');
  first!.setAttribute('poster', poster);
  const { raw, sent } = start();
  second!.setAttribute('poster', poster);
  await vi.waitFor(() => expect(raw.some((e) => e.type === 3)).toBe(true));
  expect(JSON.stringify(raw).split(btoa(SVG))).toHaveLength(3);
  expect(JSON.stringify(sent)).not.toContain(btoa(SVG));
  expect(JSON.stringify(sent).split('"poster":"data:,"')).toHaveLength(3);
});

it('cleans the address of a document type, in a snapshot and when it is added', async () => {
  const type = () =>
    document.implementation.createDocumentType('html', '', `https://a.example/schema?token=${S}`);
  const original = document.doctype;
  if (original) document.replaceChild(type(), original);
  else document.insertBefore(type(), document.documentElement);
  const { raw, sent } = start();
  expect(count(raw)).toBe(1);
  document.replaceChild(type(), document.doctype!);
  await vi.waitFor(() => expect(count(raw)).toBe(2));
  expect(count(sent)).toBe(0);
  expect(JSON.stringify(sent).split('"systemId":"https://a.example/schema"')).toHaveLength(3);
  if (original) document.replaceChild(original, document.doctype!);
  else document.doctype!.remove();
});

it('cleans changed attributes, added nodes and changed styles', async () => {
  document.head.innerHTML = '<style>.a { color: red }</style>';
  document.body.innerHTML = '<a>x</a><img><p></p><div style="color: red; margin: 1px"></div>';
  const { raw, sent } = start();
  const added = (events: eventWithTime[]) => events.filter((e) => e.type === 3);
  document.querySelector('a')!.setAttribute('href', `/reset?token=${S}#${S}`);
  document.querySelector('img')!.setAttribute('srcset', `/i.png?t=${S} 1x`);
  document.querySelector('div')!.style.backgroundImage = `url("/b.png?t=${S}")`;
  document.querySelector('a')!.setAttribute('style', `background:u\\72l(/image?token=${S})`);
  document.querySelector('p')!.innerHTML = LINKS;
  await vi.waitFor(() => expect(count(added(raw))).toBeGreaterThan(15));
  const sheet = document.styleSheets[0]!;
  sheet.insertRule(`.b { background: url("/r.png?t=${S}") }`);
  const before = count(raw);
  expect(before).toBeGreaterThan(0);
  expect(added(raw).some((e) => 'source' in e.data && e.data.source === 8)).toBe(true);
  expect(count(sent)).toBe(0);
  expect(added(sent)).toHaveLength(added(raw).length);
  expect(JSON.stringify(sent)).toMatch(/\/reset"/);
});
