/**
 * This window's desktop machine id: set only in the Electron app on a Hub
 * page it trusts; null in plain browsers.
 */
export function clientMachineId(): string | null {
  const id = typeof window !== 'undefined' ? window.electronAPI?.desktopRunnerMachineId : null;
  return typeof id === 'string' && id ? id : null;
}
