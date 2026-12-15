import { expect, it, vi } from 'vitest';
process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const { default: TestRenderer } = await import('react-test-renderer');
const { createUseEngineFallbackMigration } =
  await import('@shared/hooks/useEngineFallbackMigration');
const useEngineFallbackMigration = createUseEngineFallbackMigration(React);

type Config = { engineValidModels: Record<string, string[]> };
const config = (): Config => ({
  engineValidModels: { 'claude-code': [], 'codex-cli': ['gpt-6-astra'] },
});
const pick = (cfg: Config, engine: string) =>
  cfg.engineValidModels[engine]?.length ? null : { engine: 'codex-cli', model: 'gpt-6-astra' };
const migrate = vi.fn();

function Harness(props: { modelConfig: Config; sessionEngine: string; sid: string }) {
  useEngineFallbackMigration({
    modelConfig: props.modelConfig,
    activeSessionId: props.sid,
    sessionEngine: props.sessionEngine,
    pick,
    migrate,
  });
  return null;
}

it('does not retry after a failed save rolls the engine back, until a new config loads', async () => {
  const modelConfig = config();
  let renderer!: ReturnType<typeof TestRenderer.create>;
  const show = async (p: { modelConfig: Config; sessionEngine: string; sid: string }) => {
    await TestRenderer.act(async () => {
      if (renderer) renderer.update(<Harness {...p} />);
      else renderer = TestRenderer.create(<Harness {...p} />);
    });
  };
  await show({ modelConfig, sessionEngine: 'claude-code', sid: 'A' });
  expect(migrate).toHaveBeenCalledTimes(1);
  await show({ modelConfig, sessionEngine: 'codex-cli', sid: 'A' });
  await show({ modelConfig, sessionEngine: 'claude-code', sid: 'A' });
  expect(migrate).toHaveBeenCalledTimes(1);
  await show({ modelConfig: config(), sessionEngine: 'claude-code', sid: 'A' });
  expect(migrate).toHaveBeenCalledTimes(2);
  await TestRenderer.act(async () => renderer.unmount());
});
