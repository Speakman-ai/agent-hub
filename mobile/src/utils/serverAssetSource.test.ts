import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async () => null),
    setItem: vi.fn(async () => undefined),
    removeItem: vi.fn(async () => undefined),
  },
}));

let jwt: string | null = null;
vi.mock('./auth', () => ({ getToken: () => jwt }));

import { saveConnectionConfig, serverAssetSource } from './config';

describe('serverAssetSource', () => {
  beforeEach(async () => {
    jwt = null;
    await saveConnectionConfig({ remoteUrl: 'http://100.88.1.2:3051', apiKey: 'ahpair_tok' });
  });

  it('sends the pairing token with images and pages on the paired desktop', () => {
    expect(serverAssetSource('http://100.88.1.2:3051/uploads/shot.png')).toEqual({
      uri: 'http://100.88.1.2:3051/uploads/shot.png',
      headers: { 'X-API-Key': 'ahpair_tok' },
    });
  });

  it('keeps the pairing header next to a login token', () => {
    jwt = 'jwt-1';
    expect(serverAssetSource('http://100.88.1.2:3051/uploads/a.png').headers).toEqual({
      Authorization: 'Bearer jwt-1',
      'x-agent-hub-pairing': 'ahpair_tok',
    });
  });

  it('never sends credentials to another host or for data/file URIs', () => {
    expect(serverAssetSource('https://cdn.example.com/a.png')).toEqual({
      uri: 'https://cdn.example.com/a.png',
    });
    expect(serverAssetSource('http://100.88.1.2:9999/a.png')).toEqual({
      uri: 'http://100.88.1.2:9999/a.png',
    });
    expect(serverAssetSource('data:image/png;base64,AAAA')).toEqual({
      uri: 'data:image/png;base64,AAAA',
    });
    expect(serverAssetSource(null)).toEqual({ uri: '' });
  });
});
