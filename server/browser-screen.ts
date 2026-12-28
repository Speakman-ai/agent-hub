/**
 * Emulate another device on the open page of an agent browser: size, pixel
 * density, mobile layout and touch.
 *
 * This is CDP emulation on the live page, not a new context. Playwright takes
 * `isMobile`, `hasTouch` and `deviceScaleFactor` only when a context is
 * created, and a new context would drop sessionStorage and in-page state, the
 * request guards, the page recorder, the video and the live view, which are all
 * attached to this page. The overrides belong to the CDP session that set them,
 * so it stays open for as long as the page does.
 *
 * What Playwright does not know about the emulation is handled here:
 * - `page.screenshot()` resets the pixel density, so an emulated page is
 *   captured with `capture()`.
 * - `locator.tap()` refuses a context made without touch, so a click becomes a
 *   real touch with `tap()`.
 * - Turning touch off leaves the page without any pointer (`pointer: none`,
 *   `hover: none`) until Chromium applies its preferences again, which a
 *   capture beyond the viewport makes it do.
 */

export interface BrowserScreen {
  /** Identifies the device; the emulation changes only when this does. */
  name: string;
  /** Shown to the agent with every step. */
  label: string;
  width: number;
  height: number;
  deviceScaleFactor: number;
}

interface Cdp {
  send(method: string, params?: object): Promise<unknown>;
}

interface EmulatedPage {
  viewportSize?(): { width: number; height: number } | null;
  setViewportSize?(size: { width: number; height: number }): Promise<void>;
}

interface ScreenHost {
  page?: unknown;
  context?: unknown;
}

interface PageScreen {
  cdp: Cdp;
  /** The page's size before anything was emulated. */
  original: { width: number; height: number };
  current: BrowserScreen | null;
  /** A change is under way or failed halfway, so `current` cannot be relied on. */
  unsettled: boolean;
}

const COMMAND_TIMEOUT_MS = 10_000;
const TOUCH_POINTS = 5;

const screens = new WeakMap<object, PageScreen>();

const pageOf = (host: unknown): object | null => {
  const page = (host as ScreenHost | null)?.page;
  return page && typeof page === 'object' ? page : null;
};

const screenOf = (host: unknown): (PageScreen & { current: BrowserScreen }) | null => {
  const page = pageOf(host);
  const state = page ? screens.get(page) : undefined;
  return state?.current ? { ...state, current: state.current } : null;
};

/** The device emulated on this browser's page, or null for its own size. */
export function currentBrowserScreen(host: unknown): BrowserScreen | null {
  return screenOf(host)?.current ?? null;
}

async function limited<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('The browser did not change its screen size in time')),
          COMMAND_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function emulate(page: EmulatedPage, cdp: Cdp, screen: BrowserScreen): Promise<void> {
  const { width, height, deviceScaleFactor } = screen;
  // Playwright's own idea of the size, which clicks, the video and the live view read.
  await page.setViewportSize!({ width, height });
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    screenWidth: width,
    screenHeight: height,
    deviceScaleFactor,
    mobile: true,
    screenOrientation:
      width > height
        ? { type: 'landscapePrimary', angle: 90 }
        : { type: 'portraitPrimary', angle: 0 },
  });
  await cdp.send('Emulation.setTouchEmulationEnabled', {
    enabled: true,
    maxTouchPoints: TOUCH_POINTS,
  });
}

async function restore(page: EmulatedPage, state: PageScreen): Promise<void> {
  const { cdp, original } = state;
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false });
  await cdp.send('Emulation.clearDeviceMetricsOverride');
  await page.setViewportSize!(original);
  await cdp.send('Page.captureScreenshot', {
    format: 'jpeg',
    quality: 1,
    captureBeyondViewport: true,
    // The live view shows this picture too, so it is a whole one.
    clip: { x: 0, y: 0, ...original, scale: 1 },
  });
}

/**
 * Give the page this screen, or its own again with null. Resolves to whether
 * it changed; rejects when the browser could not do it, so nothing is tested at
 * a size nobody asked for. `beforeChange` runs only when it is about to change.
 */
export async function applyBrowserScreen(
  host: ScreenHost,
  screen: BrowserScreen | null,
  beforeChange?: () => void,
): Promise<boolean> {
  const key = pageOf(host);
  const known = key ? screens.get(key) : undefined;
  if (!known?.unsettled && (known?.current?.name ?? null) === (screen?.name ?? null)) return false;
  const page = key as EmulatedPage | null;
  const context = host.context as { newCDPSession?(page: unknown): Promise<Cdp> } | undefined;
  if (!key || !page?.setViewportSize || !context?.newCDPSession) {
    throw new Error('This browser cannot change its screen size');
  }
  beforeChange?.();
  await limited(
    (async () => {
      const state: PageScreen = known ?? {
        cdp: await context.newCDPSession!(key),
        original: page.viewportSize?.() ?? { width: 1280, height: 720 },
        current: null,
        unsettled: true,
      };
      state.unsettled = true;
      screens.set(key, state);
      if (screen) await emulate(page, state.cdp, screen);
      else await restore(page, state);
      state.current = screen;
      state.unsettled = false;
    })(),
  );
  return true;
}

/** A JPEG of the emulated page as base64, or null when nothing is emulated. */
export async function captureEmulatedScreen(
  host: unknown,
  quality: number,
): Promise<string | null> {
  const state = screenOf(host);
  if (!state) return null;
  const shot = (await state.cdp.send('Page.captureScreenshot', { format: 'jpeg', quality })) as {
    data?: string;
  };
  if (!shot?.data) throw new Error('The browser returned no picture');
  return shot.data;
}

interface TapTarget {
  click(opts?: object): Promise<void>;
  evaluate?(
    fn: (el: Element) => unknown,
    arg?: unknown,
    opts?: { timeout?: number },
  ): Promise<unknown>;
}

/** How long a tap is given to start loading another page, and that page to arrive. */
const NAVIGATION_START_MS = 100;
const NAVIGATION_COMMIT_MS = 10_000;

interface NavigatingPage {
  mainFrame?(): unknown;
  on?(event: string, listener: (arg: never) => void): unknown;
  off?(event: string, listener: (arg: never) => void): unknown;
}

/** Run `act`, then wait for the page it opens, as a Playwright click does. */
async function untilNavigated(page: NavigatingPage, act: () => Promise<void>): Promise<void> {
  if (!page.on || !page.off || !page.mainFrame) return act();
  const main = page.mainFrame();
  let started = false;
  let settle = () => {};
  const settled = new Promise<void>((resolve) => (settle = resolve));
  const isMain = (r: { isNavigationRequest(): boolean; frame(): unknown }) => {
    try {
      return r.isNavigationRequest() && r.frame() === main;
    } catch {
      return false;
    }
  };
  const onRequest = (r: never) => {
    if (isMain(r)) started = true;
  };
  const onFailed = (r: never) => {
    if (isMain(r)) settle();
  };
  const onNavigated = (frame: never) => {
    if (frame === main) settle();
  };
  page.on('request', onRequest);
  page.on('requestfailed', onFailed);
  page.on('framenavigated', onNavigated);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await act();
    await new Promise((resolve) => setTimeout(resolve, NAVIGATION_START_MS));
    if (started) {
      await Promise.race([
        settled,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, NAVIGATION_COMMIT_MS);
        }),
      ]);
    }
  } finally {
    clearTimeout(timer);
    page.off('request', onRequest);
    page.off('requestfailed', onFailed);
    page.off('framenavigated', onNavigated);
  }
}

/**
 * Touch the element with a finger when a touch device is emulated. Resolves to
 * false when none is, and the caller clicks with the mouse.
 */
export async function tapIfTouch(
  host: unknown,
  target: TapTarget,
  opts: { timeout: number },
): Promise<boolean> {
  const state = screenOf(host);
  if (!state || !target.evaluate) return false;
  // Everything a click checks (visible, stable, enabled, not covered) without the click.
  await target.click({ ...opts, trial: true });
  const point = (await target.evaluate(
    (el) => {
      // The first visible box: the middle of a link over two lines is in neither.
      for (const r of el.getClientRects()) {
        const left = Math.max(r.left, 0);
        const right = Math.min(r.right, window.innerWidth);
        const top = Math.max(r.top, 0);
        const bottom = Math.min(r.bottom, window.innerHeight);
        if (right > left && bottom > top) return { x: (left + right) / 2, y: (top + bottom) / 2 };
      }
      return null;
    },
    undefined,
    opts,
  )) as { x: number; y: number } | null;
  if (!point) throw new Error('The element has no visible area to tap');
  await untilNavigated(pageOf(host) as NavigatingPage, async () => {
    await state.cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
    await state.cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  });
  return true;
}
