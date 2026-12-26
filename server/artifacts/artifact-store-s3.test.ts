import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { Readable } from 'stream';
import { text } from 'stream/consumers';
import { describe, it, expect, vi, beforeEach } from 'vitest';

// Capture the command handed to the presigner so we can assert the response
// header overrides are threaded through.
const getSignedUrl = vi.fn();
vi.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: (...args: unknown[]) => getSignedUrl(...args),
}));

import { S3ArtifactStore } from './artifact-store-s3.js';

beforeEach(() => {
  getSignedUrl.mockReset();
});

describe('S3ArtifactStore.presignGet', () => {
  it('threads the response content-type + disposition overrides into the signed GET', async () => {
    getSignedUrl.mockResolvedValue('https://signed.example/obj?sig=1');
    const store = new S3ArtifactStore({ bucket: 'blobs', region: 'us-east-2' });

    const url = await store.presignGet('sess/art', {
      responseContentType: 'application/pdf',
      responseContentDisposition: 'inline; filename="report.pdf"',
    });

    expect(url).toBe('https://signed.example/obj?sig=1');
    const command = getSignedUrl.mock.calls[0]![1] as { input: Record<string, unknown> };
    expect(command.input.Bucket).toBe('blobs');
    expect(command.input.Key).toBe('sess/art');
    // These overrides make the direct-to-S3 download carry the reconciled type
    // instead of the object's stored (possibly generic) metadata.
    expect(command.input.ResponseContentType).toBe('application/pdf');
    expect(command.input.ResponseContentDisposition).toBe('inline; filename="report.pdf"');
  });

  it('presigns without overrides when none are supplied', async () => {
    getSignedUrl.mockResolvedValue('https://signed.example/obj');
    const store = new S3ArtifactStore({ bucket: 'blobs' });

    await store.presignGet('sess/art');

    const command = getSignedUrl.mock.calls[0]![1] as { input: Record<string, unknown> };
    expect(command.input.ResponseContentType).toBeUndefined();
    expect(command.input.ResponseContentDisposition).toBeUndefined();
  });
});

describe('S3ArtifactStore with large files', () => {
  it('uploads from disk with a known length, and reads one range', async () => {
    const sent: Array<Record<string, unknown>> = [];
    let uploaded = '';
    const send = vi.fn(async (command: { input: Record<string, unknown> }) => {
      sent.push(command.input);
      if (!command.input.Body) return { Body: Readable.from(['234']) };
      uploaded = await text(command.input.Body as Readable);
      return {};
    });
    const store = new S3ArtifactStore({ bucket: 'blobs', client: { send } as never });
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'ah-s3-')), 'v.webm');
    writeFileSync(file, '0123456789');

    await store.putFile('sess/v', file, 'video/webm', { size: 10 });
    expect(uploaded).toBe('0123456789');
    expect(sent[0]).toMatchObject({
      Bucket: 'blobs',
      Key: 'sess/v',
      ContentLength: 10,
      ContentType: 'video/webm',
    });
    expect(await text(await store.openRead('sess/v', { start: 2, end: 4 }))).toBe('234');
    expect(sent[1]).toMatchObject({ Range: 'bytes=2-4' });
    await store.openRead('sess/v');
    expect(sent[2]).not.toHaveProperty('Range');
  });
});
