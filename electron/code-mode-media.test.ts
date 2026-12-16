import { promises as fsp } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_MEDIA_BYTES,
  createCodeModeMedia,
  mediaFileName,
  parseMediaOpenRequest,
} from './code-mode-media.js';

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await fsp.rm(dir, { recursive: true, force: true });
});

describe('parseMediaOpenRequest', () => {
  it('takes an image and gives it a safe name with its extension', () => {
    const parsed = parseMediaOpenRequest({
      name: '../../etc/evil name?.png',
      contentType: 'image/PNG; charset=binary',
      bytes: new Uint8Array([1, 2]).buffer,
    });
    expect(parsed).toMatchObject({
      ok: true,
      value: { name: 'evil name_.png', contentType: 'image/png' },
    });
  });

  it('refuses other types, empty bytes and oversized images', () => {
    const bytes = new Uint8Array([1]);
    expect(parseMediaOpenRequest({ contentType: 'text/html', bytes })).toMatchObject({ ok: false });
    expect(parseMediaOpenRequest({ contentType: 'image/png', bytes: 'x' })).toMatchObject({
      ok: false,
    });
    expect(
      parseMediaOpenRequest({ contentType: 'image/png', bytes: new Uint8Array(0) }),
    ).toMatchObject({ ok: false });
    expect(
      parseMediaOpenRequest({
        contentType: 'image/png',
        bytes: new Uint8Array(MAX_MEDIA_BYTES + 1),
      }),
    ).toMatchObject({ ok: false, error: expect.stringMatching(/too large/) });
  });
});

describe('parseMediaOpenRequest inherited names', () => {
  it.each(['constructor', '__proto__', 'toString', 'hasOwnProperty'])('refuses %s', (type) => {
    expect(
      parseMediaOpenRequest({ name: 'x.png', contentType: type, bytes: new Uint8Array([1]) }),
    ).toMatchObject({ ok: false });
  });
});

describe('mediaFileName', () => {
  it('adds the type extension when the name has none', () => {
    expect(mediaFileName('', 'image/jpeg')).toBe('image.jpg');
    expect(mediaFileName('photo', 'image/webp')).toBe('photo.webp');
    expect(mediaFileName('.hidden', 'image/png')).toBe('hidden.png');
    expect(mediaFileName('C:\\Users\\me\\shot.JPEG', 'image/jpeg')).toBe('shot.JPEG');
  });
});

describe('createCodeModeMedia', () => {
  it('writes per session, reuses a path for the same bytes and removes the session dir', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'code-media-'));
    dirs.push(root);
    const media = createCodeModeMedia(path.join(root, 'media'));
    const request = { name: 'a.png', contentType: 'image/png', bytes: new Uint8Array([7, 8]) };
    const first = await media.write('s-1', request);
    expect(await media.write('s-1', request)).toBe(first);
    expect(first.startsWith(path.join(root, 'media'))).toBe(true);
    expect(path.basename(first)).toBe('a.png');
    expect([...(await fsp.readFile(first))]).toEqual([7, 8]);
    const both = await Promise.all([media.write('s-1', request), media.write('s-1', request)]);
    expect(both).toEqual([first, first]);
    const other = await media.write('s-2', request);
    await media.remove('s-1');
    await expect(fsp.stat(first)).rejects.toThrow();
    expect((await fsp.stat(other)).isFile()).toBe(true);
    await media.clear();
    await expect(fsp.stat(other)).rejects.toThrow();
  });
});

describe('createCodeModeMedia ordering', () => {
  function pausedFs() {
    const log: string[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    let pause = true;
    const fs = {
      mkdir: async (dir: string) => {
        log.push(`mkdir ${path.basename(path.dirname(dir))}`);
      },
      writeFile: async () => {
        log.push('write');
        if (pause) {
          pause = false;
          await gate;
        }
      },
      rename: async () => {
        log.push('rename');
      },
      rm: async (dir: string) => {
        log.push(`rm ${path.basename(dir)}`);
      },
    };
    return { fs, log, release };
  }
  const request = { name: 'a.png', contentType: 'image/png', bytes: new Uint8Array([1]) };

  it('removes a session only after its paused write finishes', async () => {
    const { fs, log, release } = pausedFs();
    const media = createCodeModeMedia('/m', fs);
    const writing = media.write('s-1', request);
    await new Promise((r) => setTimeout(r, 0));
    const removing = media.remove('s-1');
    await new Promise((r) => setTimeout(r, 0));
    expect(log.some((l) => l.startsWith('rm'))).toBe(false);
    release();
    await Promise.all([writing, removing]);
    expect(log.map((l) => l.split(' ')[0])).toEqual(['mkdir', 'write', 'rename', 'rm']);
  });

  it('writes a reopened session image after the old removal, so it survives', async () => {
    const { fs, log, release } = pausedFs();
    const media = createCodeModeMedia('/m', fs);
    const first = media.write('s-1', request);
    await new Promise((r) => setTimeout(r, 0));
    const removing = media.remove('s-1');
    const reopened = media.write('s-1', { ...request, bytes: new Uint8Array([2]) });
    release();
    await Promise.all([first, removing, reopened]);
    expect(log.map((l) => l.split(' ')[0])).toEqual([
      'mkdir',
      'write',
      'rename',
      'rm',
      'mkdir',
      'write',
      'rename',
    ]);
  });

  it('keeps the queue going after a failed write', async () => {
    const fs = {
      mkdir: vi.fn(async () => {}),
      writeFile: vi.fn().mockRejectedValueOnce(new Error('disk full')).mockResolvedValue(undefined),
      rename: vi.fn(async () => {}),
      rm: vi.fn(async () => {}),
    };
    const media = createCodeModeMedia('/m', fs);
    await expect(media.write('s-1', request)).rejects.toThrow('disk full');
    await media.remove('s-1');
    expect(fs.rm).toHaveBeenCalledTimes(1);
  });
});
