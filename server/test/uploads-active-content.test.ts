import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'fs';
import os from 'os';
import express from 'express';
import supertest from 'supertest';
import { vi, type Mock } from 'vitest';
import path from 'path';
import { fileURLToPath } from 'url';
import { getRequest } from './helpers.js';
import { resolveUploadsDir } from '../uploads-dir.js';
import config from '../config.js';
import {
  createObjectUploadFallback,
  LocalUploadStore,
  ObjectUploadStore,
} from '../upload-store.js';
import { S3ArtifactStore } from '../artifacts/artifact-store-s3.js';

const SERVER_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
let request: supertest.Agent;
const tempRoots: string[] = [];

function tempRoot(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'uploads-object-'));
  tempRoots.push(root);
  return root;
}
let uploadsDir: string;
const written: string[] = [];

function put(name: string, body: string | Buffer): string {
  const file = path.join(uploadsDir, name);
  writeFileSync(file, body);
  written.push(file);
  return `/uploads/${name}`;
}

beforeAll(async () => {
  request = await getRequest();
  uploadsDir = resolveUploadsDir(config, SERVER_DIR);
  mkdirSync(uploadsDir, { recursive: true });
});

afterAll(() => {
  for (const f of written) rmSync(f, { force: true });
  for (const r of tempRoots) rmSync(r, { recursive: true, force: true });
});

describe('/uploads active content', () => {
  const stamp = `${process.pid}-${Date.now()}`;

  it.each([
    ['html', '<script>localStorage.getItem("token")</script>'],
    ['svg', '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'],
  ])('serves an uploaded .%s as a sandboxed download', async (ext, body) => {
    const url = put(`active-${stamp}.${ext}`, body);
    const res = await request.get(url).expect(200);
    expect(res.headers['content-disposition']).toMatch(/^attachment/);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-security-policy']).toMatch(/^sandbox(;|$)/);
    expect(res.headers['content-security-policy']).not.toContain('allow-scripts');
  });

  it('keeps raster images inline', async () => {
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
      'base64',
    );
    const url = put(`inline-${stamp}.png`, png);
    const res = await request.get(url).expect(200);
    expect(res.headers['content-type']).toMatch(/image\/png/);
    expect(res.headers['content-disposition']).toBeUndefined();
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });
});

describe('/uploads active content from the object store', () => {
  function objectOnlyApp(getBuffer: Mock<(key: string) => Promise<Buffer>>) {
    const objectStore = {
      kind: 's3' as const,
      put: vi.fn().mockResolvedValue(undefined),
      putFile: vi.fn(),
      openRead: vi.fn(),
      getBuffer,
      delete: vi.fn().mockResolvedValue(undefined),
      presignGet: vi.fn().mockResolvedValue('https://storage.test/signed-object'),
    };
    // Empty local root: the request can only be answered by the object store.
    const store = new ObjectUploadStore(objectStore, new LocalUploadStore(tempRoot()));
    const app = express();
    app.use('/uploads', createObjectUploadFallback(store));
    return { app, objectStore };
  }

  it.each([
    ['html', 'text/html', '<script>localStorage.getItem("token")</script>'],
    [
      'svg',
      'image/svg+xml',
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    ],
  ])('delivers an object-only .%s with the full protection headers', async (ext, type, body) => {
    const { app, objectStore } = objectOnlyApp(vi.fn(async () => Buffer.from(body)));

    const response = await supertest(app).get(`/uploads/evil.${ext}`).expect(200);

    // The content response itself, not a redirect to a host we cannot control.
    expect(objectStore.presignGet).not.toHaveBeenCalled();
    expect(objectStore.getBuffer).toHaveBeenCalledWith(`uploads/evil.${ext}`);
    // Real media type, so an SVG still renders through <img> as on the disk path.
    expect(response.headers['content-type']).toContain(type);
    expect(response.headers['content-disposition']).toMatch(/^attachment/);
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['content-security-policy']).toBe('sandbox');
    const received = Buffer.isBuffer(response.body) ? response.body.toString() : response.text;
    expect(received).toBe(body);
  });

  it('falls through to 404 when the object is missing', async () => {
    const missing = Object.assign(new Error('missing'), { name: 'NoSuchKey' });
    const { app } = objectOnlyApp(
      vi.fn(async (): Promise<Buffer> => {
        throw missing;
      }),
    );
    await supertest(app).get('/uploads/gone.html').expect(404);
  });

  it('keeps the signed redirect for raster images', async () => {
    const { app, objectStore } = objectOnlyApp(vi.fn(async () => Buffer.alloc(0)));
    const response = await supertest(app).get('/uploads/shot.png').expect(307);
    expect(response.headers.location).toBe('https://storage.test/signed-object');
    expect(objectStore.getBuffer).not.toHaveBeenCalled();
  });

  it('signs object-only HTML so S3 itself answers with a generic attachment', async () => {
    vi.stubEnv('AWS_ACCESS_KEY_ID', 'AKIATESTTESTTESTTEST');
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'test-secret');
    try {
      const store = new ObjectUploadStore(
        new S3ArtifactStore({ bucket: 'blobs', region: 'us-east-2' }),
        new LocalUploadStore(tempRoot()),
      );
      const signed = new URL((await store.presignGet('evil.html'))!);
      expect(signed.searchParams.get('response-content-disposition')).toBe('attachment');
      expect(signed.searchParams.get('response-content-type')).toBe('application/octet-stream');

      const image = new URL((await store.presignGet('shot.png'))!);
      expect(image.searchParams.get('response-content-disposition')).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
