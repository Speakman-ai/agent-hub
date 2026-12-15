import { describe, expect, it } from 'vitest';
import { browserTabForLink, editorBaseOf, editorLinkTarget } from './code-mode-editor-links.js';

const EDITOR = 'http://127.0.0.1:41234/';

describe('editorLinkTarget', () => {
  it("turns the editor's forwarded-port proxy into the dev server on loopback", () => {
    expect(editorLinkTarget(`${EDITOR}proxy/5173/`, EDITOR)).toEqual({
      kind: 'browser',
      url: 'http://localhost:5173/',
      port: 5173,
    });
    expect(editorLinkTarget(`${EDITOR}proxy/3000`, EDITOR)).toMatchObject({
      url: 'http://localhost:3000/',
    });
    expect(editorLinkTarget(`${EDITOR}proxy/8080/app/x?q=1#h`, EDITOR)).toMatchObject({
      url: 'http://localhost:8080/app/x?q=1#h',
    });
    expect(editorLinkTarget(`${EDITOR}absproxy/8080/app`, EDITOR)).toMatchObject({
      url: 'http://localhost:8080/absproxy/8080/app',
    });
  });

  it('takes the port from the editor proxy prefix and keeps the app path verbatim', () => {
    expect(editorLinkTarget(`${EDITOR}proxy/5173/api/proxy/8080/users`, EDITOR)).toEqual({
      kind: 'browser',
      url: 'http://localhost:5173/api/proxy/8080/users',
      port: 5173,
    });
    expect(editorLinkTarget(`${EDITOR}absproxy/5173/a/proxy/8080/b`, EDITOR)).toMatchObject({
      url: 'http://localhost:5173/absproxy/5173/a/proxy/8080/b',
      port: 5173,
    });
    // A proxy-shaped path that does not start at the editor base is an editor page.
    expect(editorLinkTarget(`${EDITOR}static/proxy/8080/x`, EDITOR)).toEqual({ kind: 'stay' });
    expect(editorLinkTarget(`${EDITOR}proxy/80800/x`, EDITOR)).toEqual({ kind: 'stay' });
    expect(editorLinkTarget(`${EDITOR}proxy/8080x/`, EDITOR)).toEqual({ kind: 'stay' });
  });

  it('honours an editor served under a base path', () => {
    const base = editorBaseOf('http://h.test/editor/s1/?folder=/x');
    expect(base).toBe('http://h.test/editor/s1/');
    expect(editorLinkTarget('http://h.test/editor/s1/proxy/3000/a', base)).toMatchObject({
      url: 'http://localhost:3000/a',
    });
    expect(editorLinkTarget('http://h.test/proxy/3000/a', base)).toEqual({ kind: 'stay' });
    expect(editorBaseOf('vscode://x')).toBeNull();
  });

  it("keeps the editor's own pages in the editor", () => {
    expect(editorLinkTarget(`${EDITOR}?folder=/x`, EDITOR)).toEqual({ kind: 'stay' });
    expect(editorLinkTarget(`${EDITOR}proxy/99999/`, EDITOR)).toEqual({ kind: 'stay' });
  });

  it('sends other web addresses to the Browser tab and drops the rest', () => {
    expect(editorLinkTarget('https://vitejs.dev/guide', EDITOR)).toEqual({
      kind: 'browser',
      url: 'https://vitejs.dev/guide',
      port: null,
    });
    expect(editorLinkTarget('http://localhost:5173/', EDITOR)).toMatchObject({ port: null });
    expect(editorLinkTarget('vscode://file/x', EDITOR)).toEqual({ kind: 'ignore' });
    expect(editorLinkTarget('https://u:p@x.test/', EDITOR)).toEqual({ kind: 'ignore' });
    expect(editorLinkTarget('not a url', EDITOR)).toEqual({ kind: 'ignore' });
  });
});

describe('browserTabForLink', () => {
  it('reuses the tab already on that dev server, localhost or 127.0.0.1', () => {
    const tabs = [
      { id: 1, url: 'https://docs.test/' },
      { id: 2, url: 'http://127.0.0.1:5173/page' },
    ];
    expect(browserTabForLink(tabs, 1, 'http://localhost:5173/')).toEqual({ reuse: 2 });
  });

  it('loads into an empty active tab, otherwise opens a new one', () => {
    expect(browserTabForLink([], null, 'http://localhost:5173/')).toEqual({ newTab: false });
    expect(browserTabForLink([{ id: 1, url: '' }], 1, 'http://localhost:5173/')).toEqual({
      newTab: false,
    });
    expect(
      browserTabForLink([{ id: 1, url: 'https://docs.test/' }], 1, 'http://localhost:5173/'),
    ).toEqual({ newTab: true });
  });
});
