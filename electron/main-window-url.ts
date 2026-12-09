/**
 * Where the main window loads and may navigate. It always shows the bundled
 * local server (the Vite dev server in development); remote Hubs are reached
 * through the local server's Hub gateway, never by loading a Hub page here.
 */
export function mainWindowUrl(opts: { isDev: boolean; port: number }): string {
  return opts.isDev ? 'http://localhost:3050' : `http://localhost:${opts.port}`;
}

/** Whether a main-window navigation stays in the app; anything else opens externally. */
export function isAppNavigation(url: string, opts: { isDev: boolean; port: number }): boolean {
  const allowed = [`http://localhost:${opts.port}`];
  if (opts.isDev) allowed.push('http://localhost:3050');
  let origin: string;
  try {
    origin = new URL(url).origin;
  } catch {
    return false;
  }
  return allowed.includes(origin);
}

/**
 * Whether closing the last window quits the app: not on macOS, and not
 * before the first main window was created, when only startup's hidden
 * helper windows have existed.
 */
export function shouldQuitWhenAllWindowsClosed(opts: {
  platform: NodeJS.Platform;
  mainWindowCreated: boolean;
}): boolean {
  return opts.mainWindowCreated && opts.platform !== 'darwin';
}
