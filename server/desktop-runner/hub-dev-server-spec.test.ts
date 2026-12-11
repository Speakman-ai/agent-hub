import { describe, expect, it, vi } from 'vitest';
import { hubDevServerSpecOf } from './hub-dev-server-spec.js';

describe('hubDevServerSpecOf', () => {
  it("reads the Hub project's dev server with its primary port", async () => {
    const read = vi.fn(async () => ({
      id: 'web',
      prEnv: {
        devServer: {
          startCommand: 'npm run dev',
          portMap: [
            { internalPort: 3000, label: 'api' },
            { internalPort: 4200, label: 'web', primary: true },
          ],
        },
      },
    }));
    expect(await hubDevServerSpecOf('web app', read)).toMatchObject({
      startCommand: 'npm run dev',
      port: 4200,
    });
    expect(read).toHaveBeenCalledWith('/api/projects/web%20app');
  });

  it('answers null for a project without a dev server', async () => {
    expect(await hubDevServerSpecOf('web', async () => ({ id: 'web', prEnv: {} }))).toBeNull();
    expect(await hubDevServerSpecOf('web', async () => ({ id: 'web' }))).toBeNull();
  });

  it('answers undefined when the Hub could not be asked, so the caller tries again', async () => {
    expect(
      await hubDevServerSpecOf('web', async () => {
        throw new Error('offline');
      }),
    ).toBeUndefined();
    expect(await hubDevServerSpecOf('web', async () => undefined)).toBeUndefined();
    expect(await hubDevServerSpecOf(null, async () => ({}))).toBeUndefined();
  });
});
