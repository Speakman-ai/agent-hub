import { getApiBase } from './connection';

/** The Hub base this page is served from, e.g. `https://hub.example.com`. */
export function currentHubUrl(): string {
  const api = new URL(getApiBase(), window.location.href);
  api.search = '';
  api.hash = '';
  return api.href.replace(/\/api\/?$/, '');
}
