import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PREVIEW_LOCATION_MESSAGE_TYPE,
  createPreviewViewingReporter,
  type PreviewViewingPayload,
  parsePreviewLocationMessage,
  previewRouteFromHref,
} from './previewLocation';

describe('previewRouteFromHref', () => {
  it('strips the path-prefix proxy mount', () => {
    expect(
      previewRouteFromHref(
        'https://hub.example.com/api/sessions/abc/preview/proxy/orders/7?tab=x#top',
      ),
    ).toBe('/orders/7?tab=x#top');
    expect(previewRouteFromHref('https://hub.example.com/api/sessions/abc/preview/proxy')).toBe(
      '/',
    );
  });

  it('strips an extra-port sub-mount', () => {
    expect(
      previewRouteFromHref('https://hub.example.com/api/sessions/abc/preview/proxy/p/8787/admin'),
    ).toBe('/admin');
  });

  it('keeps a subdomain or direct URL path as is and drops Hub query params', () => {
    expect(previewRouteFromHref('https://abc.preview.example.com/search?q=a&ticket=t&_ah=3')).toBe(
      '/search?q=a',
    );
    expect(previewRouteFromHref('http://localhost:4200/?_ah=1')).toBe('/');
  });

  it('rejects non-http documents and garbage', () => {
    expect(previewRouteFromHref('about:blank')).toBeNull();
    expect(previewRouteFromHref('not a url')).toBeNull();
    expect(previewRouteFromHref(42)).toBeNull();
  });
});

describe('parsePreviewLocationMessage', () => {
  it('parses the location script payload', () => {
    expect(
      parsePreviewLocationMessage({
        type: PREVIEW_LOCATION_MESSAGE_TYPE,
        href: 'https://abc.preview.example.com/search',
        title: 'Search',
      }),
    ).toEqual({ route: '/search', title: 'Search' });
  });

  it('ignores other messages', () => {
    expect(parsePreviewLocationMessage({ type: 'vite:hmr', href: 'https://x/' })).toBeNull();
    expect(parsePreviewLocationMessage('hello')).toBeNull();
    expect(parsePreviewLocationMessage(null)).toBeNull();
  });
});

describe('createPreviewViewingReporter', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const at = (route: string) => ({ route, title: null });

  function setup(results: boolean[] = [], renewMs = 60_000) {
    const payloads: PreviewViewingPayload[] = [];
    const resolvers: Array<(ok: boolean) => void> = [];
    const send = vi.fn((payload: PreviewViewingPayload) => {
      payloads.push(payload);
      const next = results.shift();
      if (next !== undefined) return Promise.resolve(next);
      return new Promise<boolean>((resolve) => resolvers.push(resolve));
    });
    const reporter = createPreviewViewingReporter({
      send,
      debounceMs: 100,
      retryMinMs: 1000,
      renewMs,
      viewerId: 'pane',
    });
    const sent = () => payloads.map((p) => p.route);
    return { reporter, payloads, sent, resolvers };
  }

  it('sends only the latest page after the debounce, including a return to the delivered one', async () => {
    const { reporter, sent } = setup([true, true, true]);
    reporter.report(at('/a'));
    await vi.advanceTimersByTimeAsync(150);
    reporter.report(at('/b'));
    reporter.report(at('/a'));
    await vi.advanceTimersByTimeAsync(5000);
    expect(sent()).toEqual(['/a']);
  });

  it('retries a failed delivery with backoff until it lands', async () => {
    const { reporter, sent } = setup([false, false, true]);
    reporter.report(at('/a'));
    await vi.advanceTimersByTimeAsync(100);
    expect(sent()).toEqual(['/a']);
    await vi.advanceTimersByTimeAsync(1000);
    expect(sent()).toEqual(['/a', '/a']);
    await vi.advanceTimersByTimeAsync(1999);
    expect(sent()).toEqual(['/a', '/a']);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent()).toEqual(['/a', '/a', '/a']);
    await vi.advanceTimersByTimeAsync(50_000);
    expect(sent()).toHaveLength(3);
  });

  it('keeps one page request in flight so a pane never races itself', async () => {
    const { reporter, sent, resolvers } = setup();
    reporter.report(at('/a'));
    await vi.advanceTimersByTimeAsync(100);
    reporter.report(at('/b'));
    await vi.advanceTimersByTimeAsync(100);
    expect(sent()).toEqual(['/a']);
    resolvers[0](true);
    await vi.advanceTimersByTimeAsync(0);
    expect(sent()).toEqual(['/a', '/b']);
  });

  it('sends the page returned to after another page was in flight', async () => {
    const { reporter, sent, resolvers } = setup([true]);
    reporter.report(at('/a'));
    await vi.advanceTimersByTimeAsync(100);
    reporter.report(at('/b'));
    await vi.advanceTimersByTimeAsync(100);
    reporter.report(at('/a'));
    await vi.advanceTimersByTimeAsync(100);
    resolvers[0](true);
    await vi.advanceTimersByTimeAsync(0);
    expect(sent()).toEqual(['/a', '/b', '/a']);
  });

  it('corrects the Hub after a lost answer when the human returned to the last confirmed page', async () => {
    const { reporter, sent, resolvers } = setup([true]);
    reporter.report(at('/a'));
    await vi.advanceTimersByTimeAsync(100);
    reporter.report(at('/b'));
    await vi.advanceTimersByTimeAsync(100);
    reporter.report(at('/a'));
    await vi.advanceTimersByTimeAsync(100);
    // The Hub may have applied /b; only its answer was lost.
    resolvers[0](false);
    await vi.advanceTimersByTimeAsync(0);
    expect(sent()).toEqual(['/a', '/b', '/a']);
  });

  it('does not treat a page as delivered while its request is in flight', async () => {
    const { reporter, sent, resolvers } = setup([true]);
    reporter.report(at('/a'));
    await vi.advanceTimersByTimeAsync(100);
    reporter.report(at('/b'));
    await vi.advanceTimersByTimeAsync(100);
    reporter.report(at('/a'));
    await vi.advanceTimersByTimeAsync(100);
    reporter.report(at('/b'));
    await vi.advanceTimersByTimeAsync(100);
    resolvers[0](true);
    await vi.advanceTimersByTimeAsync(0);
    expect(sent()).toEqual(['/a', '/b']);
  });

  it('renews an unchanged page while the pane stays open', async () => {
    const { reporter, payloads } = setup(Array(10).fill(true), 1000);
    reporter.report(at('/a'));
    await vi.advanceTimersByTimeAsync(100);
    await vi.advanceTimersByTimeAsync(3000);
    expect(payloads.map((p) => [p.route, p.seq])).toEqual([
      ['/a', 1],
      ['/a', 2],
      ['/a', 3],
      ['/a', 4],
    ]);
    reporter.dispose();
    await vi.advanceTimersByTimeAsync(5000);
    expect(payloads.map((p) => p.route)).toEqual(['/a', '/a', '/a', '/a', null]);
  });

  it('numbers every report so a clear outranks a page still in flight', async () => {
    const { reporter, payloads } = setup();
    reporter.report(at('/a'));
    await vi.advanceTimersByTimeAsync(100);
    reporter.dispose();
    expect(payloads).toEqual([
      { route: '/a', viewerId: 'pane', seq: 1 },
      { route: null, viewerId: 'pane', seq: 2 },
    ]);
  });

  it('clears on dispose only after something was sent, and goes quiet after', async () => {
    const quiet = setup();
    quiet.reporter.dispose();
    expect(quiet.sent()).toEqual([]);
    const { reporter, sent } = setup([true, true]);
    reporter.report(at('/a'));
    await vi.advanceTimersByTimeAsync(100);
    reporter.dispose();
    reporter.report(at('/b'));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sent()).toEqual(['/a', null]);
  });
});
