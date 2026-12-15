import { describe, expect, it, vi } from 'vitest';
import { useEffect, useRef } from 'react';
import { renderHook } from '@testing-library/react';
import { createUseEngineFallbackMigration } from '@shared/hooks/useEngineFallbackMigration';

const useEngineFallbackMigration = createUseEngineFallbackMigration({ useEffect, useRef });

const config = () => ({
  engineValidModels: { 'claude-code': [], 'codex-cli': ['gpt-6-astra'] },
});
const pick = (cfg: ReturnType<typeof config>, engine: string) =>
  (cfg.engineValidModels as Record<string, string[]>)[engine]?.length
    ? null
    : { engine: 'codex-cli', model: 'gpt-6-astra' };

function mount(initial: { modelConfig: ReturnType<typeof config>; sessionEngine: string }) {
  const migrate = vi.fn();
  const view = renderHook(
    (props: { modelConfig: ReturnType<typeof config>; sessionEngine: string; sid: string }) =>
      useEngineFallbackMigration({
        modelConfig: props.modelConfig,
        activeSessionId: props.sid,
        sessionEngine: props.sessionEngine,
        pick,
        migrate,
      }),
    { initialProps: { ...initial, sid: 'A' } },
  );
  return { ...view, migrate };
}

describe('useEngineFallbackMigration (mounted)', () => {
  it('does not retry after a failed save rolls the engine back', () => {
    const modelConfig = config();
    const { rerender, migrate } = mount({ modelConfig, sessionEngine: 'claude-code' });
    expect(migrate).toHaveBeenCalledTimes(1);
    // Optimistic switch, then the failed save restores the old engine.
    rerender({ modelConfig, sessionEngine: 'codex-cli', sid: 'A' });
    rerender({ modelConfig, sessionEngine: 'claude-code', sid: 'A' });
    rerender({ modelConfig, sessionEngine: 'claude-code', sid: 'A' });
    expect(migrate).toHaveBeenCalledTimes(1);
  });

  it('tries once more when a new model config loads, and for another session', () => {
    const modelConfig = config();
    const { rerender, migrate } = mount({ modelConfig, sessionEngine: 'claude-code' });
    rerender({ modelConfig: config(), sessionEngine: 'claude-code', sid: 'A' });
    expect(migrate).toHaveBeenCalledTimes(2);
    rerender({ modelConfig: config(), sessionEngine: 'claude-code', sid: 'B' });
    expect(migrate).toHaveBeenCalledTimes(3);
    expect(migrate).toHaveBeenLastCalledWith('B', { engine: 'codex-cli', model: 'gpt-6-astra' });
  });

  it('leaves a session on an engine with signed-in models alone', () => {
    const { migrate } = mount({ modelConfig: config(), sessionEngine: 'codex-cli' });
    expect(migrate).not.toHaveBeenCalled();
  });
});
