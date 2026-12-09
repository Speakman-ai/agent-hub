import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { inlineServedToolResultImages, offloadToolResultImages } from './tool-result-images.js';
import type { ToolResultEvent } from './types.js';

function makeEvent(images?: ToolResultEvent['images']): ToolResultEvent {
  return {
    type: 'tool_result',
    toolUseId: 't1',
    output: '[image: image/png]',
    isError: false,
    images,
  };
}

describe('offloadToolResultImages', () => {
  let uploadsDir: string;

  beforeEach(() => {
    uploadsDir = mkdtempSync(path.join(tmpdir(), 'tool-images-'));
  });
  afterEach(() => {
    rmSync(uploadsDir, { recursive: true, force: true });
  });

  it('returns the same event untouched when there are no images', () => {
    const ev = makeEvent();
    expect(offloadToolResultImages(ev, uploadsDir)).toBe(ev);
    expect(readdirSync(uploadsDir)).toHaveLength(0);
  });

  it('writes base64 images to the uploads dir and rewrites to a served url', () => {
    const data = Buffer.from('fake-png-bytes').toString('base64');
    const out = offloadToolResultImages(
      makeEvent([{ mediaType: 'image/png', dataBase64: data }]),
      uploadsDir,
    );
    expect(out.images).toHaveLength(1);
    const img = out.images![0];
    expect(img.dataBase64).toBeUndefined();
    expect(img.url).toMatch(/^\/uploads\/tool-image-[a-f0-9-]+\.png$/);

    const files = readdirSync(uploadsDir);
    expect(files).toHaveLength(1);
    expect(readFileSync(path.join(uploadsDir, files[0])).toString()).toBe('fake-png-bytes');
  });

  it('picks the extension from the media type', () => {
    const data = Buffer.from('jpeg').toString('base64');
    const out = offloadToolResultImages(
      makeEvent([{ mediaType: 'image/jpeg', dataBase64: data }]),
      uploadsDir,
    );
    expect(out.images![0].url).toMatch(/\.jpg$/);
  });

  it('passes through images that already carry a url', () => {
    const out = offloadToolResultImages(
      makeEvent([{ mediaType: 'image', url: 'https://example.com/x.png' }]),
      uploadsDir,
    );
    expect(out.images![0].url).toBe('https://example.com/x.png');
    expect(readdirSync(uploadsDir)).toHaveLength(0);
  });

  it('drops the data (no url) when the bytes fail content validation', () => {
    // An ELF header trips validateUploadContent's executable-binary check.
    const elf = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x01, 0x01]).toString('base64');
    const out = offloadToolResultImages(
      makeEvent([{ mediaType: 'image/png', dataBase64: elf }]),
      uploadsDir,
    );
    expect(out.images![0].url).toBeUndefined();
    expect(out.images![0].dataBase64).toBeUndefined();
    expect(readdirSync(uploadsDir)).toHaveLength(0);
  });
});

describe('inlineServedToolResultImages', () => {
  let uploadsDir: string;

  beforeEach(() => {
    uploadsDir = mkdtempSync(path.join(tmpdir(), 'tool-images-'));
  });
  afterEach(() => {
    rmSync(uploadsDir, { recursive: true, force: true });
  });

  it('reads an offloaded image back into base64 so another server can store it', () => {
    const data = Buffer.from('fake-png-bytes').toString('base64');
    const served = offloadToolResultImages(
      makeEvent([{ mediaType: 'image/png', dataBase64: data }]),
      uploadsDir,
    );
    const out = inlineServedToolResultImages(served, uploadsDir, 1024);
    expect(out.images).toEqual([{ mediaType: 'image/png', dataBase64: data }]);
  });

  it('keeps URLs it cannot read or that are not tool images', () => {
    writeFileSync(path.join(uploadsDir, 'avatar.png'), 'x');
    const ev = makeEvent([
      { mediaType: 'image/png', url: '/uploads/tool-image-missing.png' },
      { mediaType: 'image/png', url: '/uploads/avatar.png' },
      { mediaType: 'image/png', url: '/uploads/../secret.png' },
      { mediaType: 'image/png', url: 'https://example.com/a.png' },
    ]);
    expect(inlineServedToolResultImages(ev, uploadsDir, 1024)).toBe(ev);
  });

  it('inlines only the images whose base64 fits the budget', () => {
    writeFileSync(path.join(uploadsDir, 'tool-image-a.png'), Buffer.alloc(300));
    writeFileSync(path.join(uploadsDir, 'tool-image-b.png'), Buffer.alloc(30));
    const big = { mediaType: 'image/png', url: '/uploads/tool-image-a.png' };
    const small = { mediaType: 'image/png', url: '/uploads/tool-image-b.png' };
    // 300 bytes are 400 base64 chars, 30 bytes are 40.
    const out = inlineServedToolResultImages(makeEvent([big, small]), uploadsDir, 399);
    expect(out.images![0]).toEqual(big);
    expect(out.images![1]!.dataBase64).toHaveLength(40);
  });
});
