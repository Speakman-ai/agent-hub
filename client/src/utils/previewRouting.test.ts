import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PREVIEW_ROUTING,
  fetchPreviewRouting,
  parsePreviewRouting,
  resetPreviewRoutingCache,
} from './previewRouting';

vi.mock('./connection', () => ({
  getApiBase: () => 'http://hub.test/api',
  getAuthHeaders: () => ({ Authorization: 'Bearer t' }),
}));

const jsonResponse = (body: unknown, ok = true) =>
  ({ ok, status: ok ? 200 : 500, json: async () => body }) as unknown as Response;

describe('parsePreviewRouting', () => {
  it('reads the subdomain base and whether the Hub is published over http', () => {
    expect(
      parsePreviewRouting({
        previewSubdomainBase: 'preview.hub.test',
        publicUrl: 'http://hub.test',
      }),
    ).toEqual({ subdomainBase: 'preview.hub.test', insecure: true });
    expect(parsePreviewRouting({ publicUrl: 'https://hub.test' })).toEqual({
      subdomainBase: null,
      insecure: false,
    });
  });

  it('answers the default for a malformed body', () => {
    expect(parsePreviewRouting(null)).toEqual(DEFAULT_PREVIEW_ROUTING);
    expect(parsePreviewRouting({ previewSubdomainBase: 7, publicUrl: 'nope' })).toEqual(
      DEFAULT_PREVIEW_ROUTING,
    );
  });
});

describe('fetchPreviewRouting', () => {
  beforeEach(() => resetPreviewRoutingCache());

  it('fetches /config once with the auth headers and shares the answer', async () => {
    const fetchFn = vi.fn(async () => jsonResponse({ previewSubdomainBase: 'p.hub.test' }));
    const [a, b] = await Promise.all([fetchPreviewRouting(fetchFn), fetchPreviewRouting(fetchFn)]);
    expect(a).toEqual({ subdomainBase: 'p.hub.test', insecure: false });
    expect(b).toBe(a);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn).toHaveBeenCalledWith('http://hub.test/api/config', {
      headers: { Authorization: 'Bearer t' },
    });
  });

  it('answers the default on a failed fetch and asks again next time', async () => {
    const failing = vi.fn(async () => jsonResponse({}, false));
    expect(await fetchPreviewRouting(failing)).toEqual(DEFAULT_PREVIEW_ROUTING);
    const working = vi.fn(async () => jsonResponse({ previewSubdomainBase: 'p.hub.test' }));
    expect(await fetchPreviewRouting(working)).toEqual({
      subdomainBase: 'p.hub.test',
      insecure: false,
    });
    expect(working).toHaveBeenCalledTimes(1);
  });
});
