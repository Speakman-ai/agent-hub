import { describe, expect, it } from 'vitest';
import { browserOpenTarget, parseBrowserOpenRequest } from './code-view-open-url.js';

describe('parseBrowserOpenRequest', () => {
  it('accepts an absolute http address and focuses by default', () => {
    expect(parseBrowserOpenRequest({ url: ' http://localhost:4200/app ' })).toEqual({
      ok: true,
      value: { url: 'http://localhost:4200/app', focus: true },
    });
  });

  it('keeps focus off when asked, as an automatic open does', () => {
    const parsed = parseBrowserOpenRequest({ url: 'https://preview.example/', focus: false });
    expect(parsed).toEqual({ ok: true, value: { url: 'https://preview.example/', focus: false } });
  });

  it('refuses a missing, relative or malformed address', () => {
    expect(parseBrowserOpenRequest(null)).toMatchObject({ ok: false });
    expect(parseBrowserOpenRequest({})).toMatchObject({ ok: false, error: 'No address to open.' });
    expect(parseBrowserOpenRequest({ url: '/preview/abc' })).toMatchObject({
      ok: false,
      error: 'The address is not a valid URL.',
    });
  });

  it('refuses non-web schemes and credentials in the address', () => {
    expect(parseBrowserOpenRequest({ url: 'file:///etc/hosts' })).toMatchObject({
      ok: false,
      error: 'The browser opens web addresses (http and https) only.',
    });
    expect(parseBrowserOpenRequest({ url: 'http://user:pw@localhost:3000/' })).toMatchObject({
      ok: false,
      error: 'The address must not carry credentials.',
    });
  });
});

describe('parseBrowserOpenRequest localUrl', () => {
  it('keeps a loopback localUrl and drops any other', () => {
    expect(
      parseBrowserOpenRequest({ url: 'http://hub.test/x', localUrl: 'http://localhost:4100/' }),
    ).toEqual({
      ok: true,
      value: { url: 'http://hub.test/x', focus: true, localUrl: 'http://localhost:4100/' },
    });
    for (const localUrl of ['https://evil.example/', 'file:///etc/hosts', 'nope', 42]) {
      const parsed = parseBrowserOpenRequest({ url: 'http://hub.test/x', localUrl });
      expect(parsed).toEqual({ ok: true, value: { url: 'http://hub.test/x', focus: true } });
    }
  });
});

describe('browserOpenTarget', () => {
  const local = ['192.168.50.45', '::1'];
  const localUrl = 'http://localhost:4100/';

  it("opens the dev server's loopback port when the preview URL is the app's own server", () => {
    // The Hub proxy on the desktop app's server port, reached by the machine's LAN address.
    const proxy = 'http://192.168.50.45:3052/api/sessions/s1/preview/proxy/';
    expect(browserOpenTarget({ url: proxy, focus: true, localUrl }, local)).toBe(localUrl);
    expect(
      browserOpenTarget(
        { url: 'http://127.0.0.1:3052/api/sessions/s1/preview/proxy/', focus: true, localUrl },
        local,
      ),
    ).toBe(localUrl);
    // A direct port rewritten to the LAN host: the dev server listens on loopback only.
    expect(
      browserOpenTarget({ url: 'http://192.168.50.45:4100/', focus: true, localUrl }, local),
    ).toBe(localUrl);
  });

  it('keeps a remote Hub address, and the URL as given without a localUrl', () => {
    const remote = 'https://hub.example.com/api/sessions/s1/preview/proxy/';
    expect(browserOpenTarget({ url: remote, focus: true, localUrl }, local)).toBe(remote);
    const lan = 'http://192.168.50.45:3052/api/sessions/s1/preview/proxy/';
    expect(browserOpenTarget({ url: lan, focus: true }, local)).toBe(lan);
  });
});
