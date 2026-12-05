import { describe, expect, it } from 'vitest';
import { withHubSetCookies } from './proxy-set-cookie.js';

const res = (cookie?: string | string[]) => ({ getHeader: () => cookie });

describe('withHubSetCookies', () => {
  it('keeps the Hub cookie next to the upstream app cookie', () => {
    expect(
      withHubSetCookies(res('ahub_pairing=t; HttpOnly'), {
        'Set-Cookie': ['app=1'],
        'content-type': 'text/html',
      }),
    ).toEqual({ 'set-cookie': ['ahub_pairing=t; HttpOnly', 'app=1'], 'content-type': 'text/html' });
  });

  it('adds the Hub cookies when the upstream sets none, and changes nothing without Hub cookies', () => {
    expect(withHubSetCookies(res(['a=1', 'b=2']), {})).toEqual({ 'set-cookie': ['a=1', 'b=2'] });
    const upstream = { 'set-cookie': ['app=1'] };
    expect(withHubSetCookies(res(), upstream)).toBe(upstream);
  });
});
