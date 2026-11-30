import { spawn } from 'child_process';
import { execa } from 'execa';
import { vi, expect, it } from 'vitest';
import { runClaude } from '../heartbeat.js';
// No mock style makes a direct call on a CLI name acceptable: a factory mock
// means the call only hits the stub, a spy or passthrough runs the real CLI.
vi.mock('child_process', () => ({ spawn: vi.fn() }));
vi.mock('execa', { spy: true });
spawn('claude', ['-p', 'hi']);
execa('codex', []);
it('passthrough mock', async () => {
  vi.doMock('child_process', async (importOriginal) => ({ ...(await importOriginal()) }));
  const cp = await import('child_process');
  cp.spawnSync('gemini', []);
});
// The supported pattern: the code under test spawns, the test asserts.
it('asserts on the mocked spawn', async () => {
  await runClaude('hi');
  expect(spawn).toHaveBeenCalledWith('claude', expect.any(Array), expect.any(Object));
  expect(vi.mocked(spawn).mock.calls[0][0]).toBe('claude');
  expect(execa).not.toHaveBeenCalledWith('codex', []);
});
