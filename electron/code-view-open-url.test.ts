import { describe, expect, it } from 'vitest';
import { parseBrowserOpenRequest } from './code-view-open-url.js';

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
