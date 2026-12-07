/**
 * Whether a card's or Finalize run's `pr_url` opens as a link: a GitHub (or
 * other web) URL, or an Agent Hub native PR route (`/projects/<id>/pulls/<n>`).
 * A desktop project with no remote records `local-branch:<base>...<head>`
 * instead, which names branches in the project folder and has no page.
 */
export function isOpenablePrUrl(url: string | null | undefined): url is string {
  if (!url) return false;
  return /^https?:\/\//i.test(url) || (url.startsWith('/') && !url.startsWith('//'));
}
