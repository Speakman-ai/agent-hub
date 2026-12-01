import { describe, expect, it } from 'vitest';
import {
  describeDesktopRuntimeSelection,
  selectDesktopRuntime,
} from './desktop-runtime-selection.js';
import { coerceDesktopRuntimeMode } from './desktop-runtime.js';

describe('selectDesktopRuntime', () => {
  it('auto runs desktops in a Hub-host container when FINALIZE_RUNNER_BACKEND is unset', () => {
    const s = selectDesktopRuntime({ configured: 'auto' });
    expect(s).toMatchObject({
      available: true,
      configured: 'auto',
      kind: 'container',
      containerPlacement: 'hub-docker',
    });
    expect(s.reason).toMatch(/Docker on the Hub host/);
  });

  it('runs containers on the runner fleet when FINALIZE_RUNNER_BACKEND=remote', () => {
    const s = selectDesktopRuntime({ configured: 'auto', finalizeRunnerBackend: ' Remote ' });
    expect(s.kind).toBe('container');
    expect(s.containerPlacement).toBe('runner-fleet');
    expect(s.reason).toMatch(/runner fleet/);
  });

  it('treats an explicit container the same as auto', () => {
    const s = selectDesktopRuntime({ configured: 'container', finalizeRunnerBackend: 'local' });
    expect(s.kind).toBe('container');
    expect(s.containerPlacement).toBe('hub-docker');
    expect(s.configured).toBe('container');
  });

  it('never returns a non-container backend', () => {
    for (const configured of ['auto', 'container'] as const) {
      for (const backend of [undefined, null, 'remote', 'local']) {
        const s = describeDesktopRuntimeSelection({ configured, finalizeRunnerBackend: backend });
        expect(s.available).toBe(true);
        expect(s.kind).toBe('container');
      }
    }
  });
});

describe('coerceDesktopRuntimeMode', () => {
  it('accepts known modes case-insensitively and defaults typos to auto', () => {
    expect(coerceDesktopRuntimeMode(' Container ')).toBe('container');
    expect(coerceDesktopRuntimeMode('auto')).toBe('auto');
    expect(coerceDesktopRuntimeMode('containr')).toBe('auto');
    expect(coerceDesktopRuntimeMode(undefined)).toBe('auto');
  });

  it('coerces a stale firecracker value to auto so old configs still boot', () => {
    expect(coerceDesktopRuntimeMode('firecracker')).toBe('auto');
    expect(coerceDesktopRuntimeMode(' Firecracker ')).toBe('auto');
    const s = selectDesktopRuntime({ configured: coerceDesktopRuntimeMode('firecracker') });
    expect(s.kind).toBe('container');
  });
});
