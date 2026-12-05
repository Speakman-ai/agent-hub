/**
 * Response headers with the Hub's own Set-Cookie values kept. `writeHead`
 * replaces any header the response already carries, so cookies the Hub set
 * on this response before proxying (the preview ticket cookie, the desktop
 * pairing cookie) would be lost whenever the upstream sets a cookie too.
 */
export function withHubSetCookies(
  res: { getHeader(name: string): unknown },
  upstream: Record<string, string | string[]>,
): Record<string, string | string[]> {
  const hub = res.getHeader('set-cookie');
  if (hub === undefined || hub === null) return upstream;
  const own = (Array.isArray(hub) ? hub : [hub]).map(String);
  const key = Object.keys(upstream).find((k) => k.toLowerCase() === 'set-cookie');
  const theirs = key ? upstream[key] : [];
  const merged = { ...upstream };
  if (key) delete merged[key];
  merged['set-cookie'] = [...own, ...(Array.isArray(theirs) ? theirs : [theirs])];
  return merged;
}
