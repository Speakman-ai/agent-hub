/**
 * Process-wide DesktopRuntime. Built lazily on first use from the selection
 * rules in desktop-runtime-selection.ts, so a Hub that never runs a desktop
 * never starts the idle sweep.
 *
 * Env:
 *   - AGENT_HUB_DESKTOP_MAX_RUNNING: Hub-wide cap on running desktops (default 4).
 *   - AGENT_HUB_DESKTOP_IMAGE / _MEMORY / _CPUS: see desktop-container-args.ts.
 *   - AGENT_HUB_DESKTOP_HOME_BUCKET / _HOME_DIR: fleet home snapshots, see
 *     desktop-home-store.ts.
 */
import path from 'path';
import config from '../config.js';
import { createHomeSpools, type HomeSpools } from './desktop-home-spool.js';
import { getActiveOrgId } from '../orgs.js';
import {
  describeDesktopRuntimeSelection,
  type DesktopRuntimeHostState,
  selectDesktopRuntime,
  type DesktopContainerPlacement,
} from './desktop-runtime-selection.js';
import { createHubDockerDesktopHost, type DesktopContainerHost } from './container-desktop-host.js';
import { createFleetDesktopHost, sweepDesktopHomeObjects } from './fleet-desktop-host.js';
import {
  createContainerDesktopRuntime,
  DEFAULT_DESKTOP_MAX_RUNNING,
  type ContainerDesktopRuntime,
} from './container-desktop-runtime.js';
import { resolveDesktopHomeStore, type DesktopHomeStore } from './desktop-home-store.js';
import { hasTrackedDesktopHomeObjects } from './desktop-containers-store.js';
import {
  getDesktopRuntime,
  getDesktopRuntimeForLiveView,
  registerDesktopRuntime,
  unregisterDesktopRuntime,
} from './desktop-runtime-registry.js';
import type { DesktopRuntime } from './desktop-runtime.js';

/** This host's inputs to the desktop runtime selection rules. */
export function desktopHostState(): DesktopRuntimeHostState {
  return {
    configured: config.desktopRuntime,
    finalizeRunnerBackend: process.env.FINALIZE_RUNNER_BACKEND,
  };
}

let homeStore: Promise<DesktopHomeStore> | null = null;
let runtime: ContainerDesktopRuntime | null = null;

let spools: HomeSpools | null = null;

/** Hub-side home transfer spools, under `<dataDir>/desktop-home-spool`. */
export function getDesktopHomeSpools(): HomeSpools {
  spools ??= createHomeSpools(path.join(config.dataDir, 'desktop-home-spool'));
  return spools;
}

export function getDesktopHomeStore(): Promise<DesktopHomeStore> {
  homeStore ??= resolveDesktopHomeStore(process.env, config.dataDir);
  return homeStore;
}

export function resolveDesktopMaxRunning(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number.parseInt(env.AGENT_HUB_DESKTOP_MAX_RUNNING?.trim() ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_DESKTOP_MAX_RUNNING;
}

export function createDesktopContainerHost(
  placement: DesktopContainerPlacement,
): DesktopContainerHost {
  if (placement === 'hub-docker') return createHubDockerDesktopHost();
  return createFleetDesktopHost({
    homeStore: getDesktopHomeStore,
    orgId: () => {
      try {
        return getActiveOrgId();
      } catch {
        return '';
      }
    },
  });
}

/**
 * The container runtime, built and registered with the desktop runtime
 * registry on first use.
 */
export function getContainerDesktopRuntime(
  placement?: DesktopContainerPlacement,
): ContainerDesktopRuntime {
  if (runtime) return runtime;
  const resolved = placement ?? selectDesktopRuntime(desktopHostState()).containerPlacement;
  const hosts = new Map<DesktopContainerPlacement, DesktopContainerHost>();
  const hostFor = (p: DesktopContainerPlacement) => {
    let h = hosts.get(p);
    if (!h) hosts.set(p, (h = createDesktopContainerHost(p)));
    return h;
  };
  runtime = createContainerDesktopRuntime({
    host: hostFor(resolved),
    // Computers recorded on the other placement before a switch are stopped
    // and deleted through that placement's own host.
    hostFor,
    maxRunning: resolveDesktopMaxRunning(),
  });
  registerDesktopRuntime(runtime);
  return runtime;
}

/**
 * The runtime the `computer` tool drives on this host, per the selection
 * rules, tracked as agent ops (see getDesktopRuntime) so the Agent browser
 * pane follows the agent onto the desktop.
 */
export function getActiveDesktopRuntime(): DesktopRuntime {
  const selection = selectDesktopRuntime(desktopHostState());
  const built = getContainerDesktopRuntime(selection.containerPlacement);
  const container = getDesktopRuntime('container');
  if (container) return container;
  registerDesktopRuntime(built);
  return getDesktopRuntime('container') ?? built;
}

/**
 * Boot wiring. Registers the container runtime, then re-attaches desktops
 * left running by the previous process, so idle stop still applies to them.
 */
export async function registerContainerDesktopRuntimeOnBoot(): Promise<void> {
  try {
    const selection = describeDesktopRuntimeSelection(desktopHostState());
    await getContainerDesktopRuntime(selection.containerPlacement).adopt();
  } catch (err) {
    console.warn(
      `[desktop] container runtime not registered: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

let janitor: ReturnType<typeof setInterval> | null = null;

/**
 * Retry deleting desktop home objects that must go (stale uploads, replaced
 * snapshots, writes the Hub abandoned). Hub-wide and placement-independent:
 * those objects outlive the computer records and placement switches. Does
 * nothing until something is tracked.
 */
export function startDesktopHomeJanitor(everyMs = 5 * 60_000): void {
  if (janitor) return;
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      // Transfer spools left by a failed removal or a restart (cheap readdir).
      const spoolsLeft = await getDesktopHomeSpools().sweep();
      if (spoolsLeft)
        console.warn(`[desktop] ${spoolsLeft} home transfer spool(s) still pending deletion`);
      if (!hasTrackedDesktopHomeObjects()) return;
      const pending = await sweepDesktopHomeObjects(await getDesktopHomeStore());
      if (pending) console.warn(`[desktop] ${pending} home object(s) still pending deletion`);
    } catch (err) {
      console.warn(
        `[desktop] home object sweep failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      running = false;
    }
  };
  janitor = setInterval(() => void run(), everyMs);
  (janitor as { unref?: () => void }).unref?.();
  void run();
}

export function __resetDesktopRuntimeForTests(): void {
  if (janitor) clearInterval(janitor);
  janitor = null;
  spools = null;
  if (runtime) unregisterDesktopRuntime('container');
  runtime?.dispose();
  runtime = null;
  homeStore = null;
}

/**
 * The registered runtime for the backend this host selects, untracked (see
 * getDesktopRuntimeForLiveView), or null when that backend is unavailable or
 * was never built. Never builds one: the live view only observes desktops and
 * must not start the idle sweep.
 */
export function getLiveViewDesktopRuntime(): DesktopRuntime | null {
  const selection = describeDesktopRuntimeSelection(desktopHostState());
  return getDesktopRuntimeForLiveView(selection.kind);
}
