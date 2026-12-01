/**
 * True when the server runs as a single-tenant local bundled install
 * (Electron desktop, `npm run dev:local`). The signal is the
 * `AGENT_HUB_MODE` env var, set only by the process that owns the
 * deployment, so no Settings toggle can flip it on a deployed server.
 * See `isLocalBundledServer` in `auth.ts`, which re-exports this.
 */
export function isLocalBundledServer(): boolean {
  return process.env.AGENT_HUB_MODE === 'local';
}
