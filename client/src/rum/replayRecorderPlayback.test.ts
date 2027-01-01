/**
 * The recorder the replay setup copies into an app (`rum-setup` skill), with the real rrweb at
 * both ends: what it leaves of a page is enough for the player to show the page and its clicks.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { eventWithTime } from '@rrweb/types';
import { record, Replayer } from 'rrweb';
import ts from 'typescript';
import { afterEach, expect, it, vi } from 'vitest';

const FILE = path.resolve(
  process.cwd(),
  '../server/default-skills/rum-setup/references/replay-recorder.ts',
);

const STYLES =
  ':root{--brand:#1d4ed8;--gap:12px;--font:ui-sans-serif,"Segoe UI";--next:https://a.example/x}' +
  '.top{background:var(--brand)}.column{padding:var(--gap)}';
const PAGE = `
  <header class="top md:w-1/2" id="top">Shop</header>
  <main class="columns" data-state="open">
    <section class="column" style="width: 320px; --brand: red">
      <img src="/i.png" width="80" height="48" class="picture">
      <table><tbody><tr><td colspan="2">1</td></tr></tbody></table>
      <svg viewBox="0 0 24 24"><linearGradient id="paint"></linearGradient>
        <symbol id="icon"><path d="M4 12l5 5"></path></symbol>
        <use href="#icon" fill="url(#paint)"></use></svg>
    </section>
    <form class="column"><input type="checkbox" name="news" checked><button type="button" class="buy">Buy</button></form>
  </main>`;

let end: Array<() => unknown> = [];
afterEach(() => {
  for (const stop of end) stop();
  end = [];
  document.head.innerHTML = '';
  document.body.innerHTML = '';
});

/** Names, classes, sizes and state of every element, without text and what is private. */
const outlineOf = (root: Element) =>
  [root, ...root.querySelectorAll('*')].map((element) => [
    element.tagName.toLowerCase(),
    element.parentElement?.tagName.toLowerCase(),
    ...[
      'id',
      'class',
      'width',
      'height',
      'colspan',
      'viewBox',
      'd',
      'data-state',
      'type',
      'name',
    ].map((name) => element.getAttribute(name) || null),
  ]);

it('shows the structure, classes, sizes, icons and clicks of the page', async () => {
  const js = ts.transpile(readFileSync(FILE, 'utf8'), {
    module: ts.ModuleKind.ESNext,
    target: ts.ScriptTarget.ES2022,
  });
  const url = `data:text/javascript,${encodeURIComponent(js)}`;
  const { createEventCleaner } = await import(/* @vite-ignore */ url);
  const clean = createEventCleaner();
  document.head.innerHTML = `<style>${STYLES}</style>`;
  document.body.innerHTML = PAGE;
  const raw: eventWithTime[] = [];
  const sent: eventWithTime[] = [];
  end.push(
    record({
      emit: (event) => {
        raw.push(structuredClone(event));
        sent.push(clean(event));
      },
      maskAllInputs: true,
      maskTextSelector: '*',
    })!,
  );
  const added = document.createElement('div');
  added.className = 'card added';
  added.setAttribute('style', 'height: 40px');
  document.querySelector('.column')!.append(added);
  document.querySelector('.picture')!.setAttribute('width', '160');
  const clicks = (events: eventWithTime[]) =>
    events.filter((e) => e.type === 3 && 'source' in e.data && e.data.source === 2);
  document
    .querySelector('.buy')!
    .dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 30, clientY: 40 }));
  await vi.waitFor(() => {
    expect(clicks(raw).length).toBeGreaterThan(0);
    expect(JSON.stringify(raw)).toContain('card added');
  });
  // Where it was, and on what.
  expect(clicks(sent)).toEqual(clicks(raw));

  const page = outlineOf(document.body);
  end.pop()!();
  // jsdom lacks this, and the player plays only in a frame that has it.
  const frames = HTMLIFrameElement.prototype;
  Object.defineProperty(frames, 'sandbox', {
    configurable: true,
    get(this: HTMLIFrameElement) {
      return (this.getAttribute('sandbox') ?? '').split(' ');
    },
  });
  end.push(() => Reflect.deleteProperty(frames, 'sandbox'));
  const replayer = new Replayer(sent, { root: document.body, mouseTail: false });
  end.push(() => replayer.destroy());
  const clicked: string[] = [];
  replayer.on('mouse-interaction', (event) => {
    const { target } = event as { target: Element };
    clicked.push(target.className);
  });
  replayer.play();
  const shown = () => replayer.iframe.contentDocument!;
  await vi.waitFor(() => {
    expect(clicked).toContain('buy');
    expect(shown().querySelector('.card.added')).not.toBeNull();
  });
  // The player's own mark for what is under the mouse.
  for (const element of shown().querySelectorAll('[class$=":hover"]')) {
    element.classList.remove(':hover');
  }
  expect(outlineOf(shown().body)).toEqual(page);
  expect(shown().querySelector<HTMLElement>('section')!.style.width).toBe('320px');
  expect(shown().querySelector<HTMLInputElement>('[name=news]')!.checked).toBe(true);
  expect(shown().querySelector('use')!.getAttribute('href')).toBe('#icon');
  expect(shown().querySelector('use')!.getAttribute('fill')).toBe('url("#paint")');
  const css = JSON.stringify(sent);
  expect(css).toMatch(/--brand: ?#1d4ed8/);
  expect(css).toMatch(/--gap: ?12px/);
  expect(css).toContain('Segoe UI');
  expect(css).not.toContain('--next');
  expect(shown().body.textContent).not.toMatch(/Shop|Buy/);
});
