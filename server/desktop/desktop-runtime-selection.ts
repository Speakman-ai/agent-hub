/**
 * Pick where this host runs agent desktops. Desktops always run in
 * containers; the only choice is placement: the Finalize runner fleet when
 * FINALIZE_RUNNER_BACKEND=remote, else Docker on the Hub host.
 */
import type { DesktopRuntimeKind, DesktopRuntimeMode } from './desktop-runtime.js';

/** Where the container backend runs its desktops. */
export type DesktopContainerPlacement = 'runner-fleet' | 'hub-docker';

export interface DesktopRuntimeHostState {
  configured: DesktopRuntimeMode;
  /** Value of FINALIZE_RUNNER_BACKEND; `remote` sends containers to the runner fleet. */
  finalizeRunnerBackend?: string | null;
}

export interface DesktopRuntimeSelection {
  available: true;
  configured: DesktopRuntimeMode;
  kind: DesktopRuntimeKind;
  containerPlacement: DesktopContainerPlacement;
  reason: string;
}

export class DesktopRuntimeUnavailableError extends Error {
  readonly code = 'desktop_runtime_unavailable';
  constructor(message: string) {
    super(message);
    this.name = 'DesktopRuntimeUnavailableError';
  }
}

function containerPlacement(backend: string | null | undefined): DesktopContainerPlacement {
  return (backend ?? '').trim().toLowerCase() === 'remote' ? 'runner-fleet' : 'hub-docker';
}

function containerWhere(placement: DesktopContainerPlacement): string {
  return placement === 'runner-fleet'
    ? 'on the runner fleet (FINALIZE_RUNNER_BACKEND=remote)'
    : 'in Docker on the Hub host';
}

/** Never throws. */
export function describeDesktopRuntimeSelection(
  host: DesktopRuntimeHostState,
): DesktopRuntimeSelection {
  const placement = containerPlacement(host.finalizeRunnerBackend);
  return {
    available: true,
    configured: host.configured,
    kind: 'container',
    containerPlacement: placement,
    reason: `Desktops run in containers ${containerWhere(placement)}.`,
  };
}

/** Resolve the backend to use. */
export function selectDesktopRuntime(host: DesktopRuntimeHostState): DesktopRuntimeSelection {
  return describeDesktopRuntimeSelection(host);
}
