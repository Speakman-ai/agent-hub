import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PREVIEW_LOCATION_MESSAGE_TYPE } from '@shared/utils/previewLocation';
import { usePreviewViewingReport } from './usePreviewViewingReport';

vi.mock('../utils/connection', () => ({
  getApiBase: () => 'http://hub.test/api',
  getAuthHeaders: () => ({ Authorization: 'Bearer t' }),
}));
vi.mock('../utils/gatewayProject', () => ({ gatewayProjectHeaders: () => ({}) }));

function crossOriginFrame(): Window {
  return {
    get location(): Location {
      throw new DOMException('Blocked', 'SecurityError');
    },
  } as unknown as Window;
}

function post(source: Window, data: unknown) {
  window.dispatchEvent(new MessageEvent('message', { data, source }));
}

describe('usePreviewViewingReport', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    fetchMock = vi.fn().mockResolvedValue(new Response('{}'));
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function setup(frame: Window) {
    const iframeRef = { current: { contentWindow: frame } as unknown as HTMLIFrameElement };
    return renderHook(({ active }) => usePreviewViewingReport('sess-1', iframeRef, active), {
      initialProps: { active: true },
    });
  }

  function rawBodies() {
    return fetchMock.mock.calls.map((c) => JSON.parse(String(c[1].body)));
  }

  /** Report contents without the pane's ordering fields. */
  function bodies() {
    return rawBodies().map(({ viewerId: _v, seq: _s, ...rest }) => rest);
  }

  it('reports the route the location script posts from its own iframe', () => {
    const frame = crossOriginFrame();
    setup(frame);
    post(frame, {
      type: PREVIEW_LOCATION_MESSAGE_TYPE,
      href: 'https://sess-1.preview.example.com/search?ticket=x',
      title: 'Search',
    });
    vi.advanceTimersByTime(500);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('http://hub.test/api/sessions/sess-1/preview/viewing');
    expect(fetchMock.mock.calls[0][1].method).toBe('PUT');
    expect(bodies()[0]).toEqual({ route: '/search', title: 'Search' });
    expect(rawBodies()[0]).toMatchObject({ seq: 1, viewerId: expect.any(String) });
  });

  it('ignores messages from other windows and repeats of the same page', () => {
    const frame = crossOriginFrame();
    setup(frame);
    post(crossOriginFrame(), {
      type: PREVIEW_LOCATION_MESSAGE_TYPE,
      href: 'https://evil.example.com/x',
    });
    vi.advanceTimersByTime(500);
    expect(fetchMock).not.toHaveBeenCalled();

    const msg = { type: PREVIEW_LOCATION_MESSAGE_TYPE, href: 'https://p.example.com/a' };
    post(frame, msg);
    vi.advanceTimersByTime(500);
    post(frame, msg);
    vi.advanceTimersByTime(500);
    expect(bodies()).toEqual([{ route: '/a' }]);
  });

  it('drops a pending page when the human returns to the reported one inside the debounce', () => {
    const frame = crossOriginFrame();
    setup(frame);
    const at = (path: string) => ({
      type: PREVIEW_LOCATION_MESSAGE_TYPE,
      href: `https://p.example.com${path}`,
    });
    post(frame, at('/a'));
    vi.advanceTimersByTime(500);
    post(frame, at('/b'));
    vi.advanceTimersByTime(100);
    post(frame, at('/a'));
    vi.advanceTimersByTime(1000);
    expect(bodies()).toEqual([{ route: '/a' }]);
  });

  it('retries a report the Hub did not accept, without another navigation', async () => {
    const frame = crossOriginFrame();
    setup(frame);
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 503 }));
    post(frame, { type: PREVIEW_LOCATION_MESSAGE_TYPE, href: 'https://p.example.com/orders' });
    await vi.advanceTimersByTimeAsync(500);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(bodies()).toEqual([{ route: '/orders' }, { route: '/orders' }]);
    await vi.advanceTimersByTimeAsync(10000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('reads a same-origin iframe directly and clears the report when the iframe goes away', () => {
    const frame = {
      location: { href: 'https://hub.example.com/api/sessions/sess-1/preview/proxy/orders' },
      document: { title: '' },
    } as unknown as Window;
    const hook = setup(frame);
    vi.advanceTimersByTime(1500 + 500);
    expect(bodies()).toEqual([{ route: '/orders' }]);
    hook.rerender({ active: false });
    expect(bodies()).toEqual([{ route: '/orders' }, { route: null }]);
  });
});
