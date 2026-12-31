import { describe, expect, it } from 'vitest';
import { HubDiskFullError, hubDisks, isDiskFullError, readDiskSpace } from './disk-space.js';

describe('hubDisks', () => {
  const onDisks = (devices: Record<string, number>) => async (p: string) => devices[p] ?? null;

  it('watches the temp folder and the data folder when they are on two disks', async () => {
    const disks = await hubDisks('/data', '/tmp', onDisks({ '/tmp': 1, '/data': 2 }));
    expect(disks.map((d) => [d.name, d.path])).toEqual([
      ['system disk', '/tmp'],
      ['data disk', '/data'],
    ]);
  });

  it('watches one disk once', async () => {
    const disks = await hubDisks('/data', '/tmp', onDisks({ '/tmp': 1, '/data': 1 }));
    expect(disks).toEqual([{ key: 'data', name: 'disk', path: '/data' }]);
  });
});

describe('readDiskSpace', () => {
  it('reads a real disk, and null for a path that is not there', async () => {
    const space = await readDiskSpace(process.cwd());
    expect(space!.totalBytes).toBeGreaterThanOrEqual(space!.freeBytes);
    expect(await readDiskSpace('/no/such/folder')).toBeNull();
  });
});

describe('isDiskFullError', () => {
  it.each([
    Object.assign(new Error('write'), { code: 'ENOSPC' }),
    Object.assign(new Error('x'), { code: 'SQLITE_FULL' }),
    Object.assign(new Error('Command failed: git'), {
      stderr: 'fatal: write error: No space left on device',
    }),
    new HubDiskFullError('pack the code', null),
  ])('recognises %s', (err) => expect(isDiskFullError(err)).toBe(true));

  it.each([new Error('Refusing to create empty bundle'), null, 'ENOSPC'])(
    'leaves %s alone',
    (err) => expect(isDiskFullError(err)).toBe(false),
  );
});
