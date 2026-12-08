import { describe, expect, it } from 'vitest';
import { isPlainHttpHostTrusted, localSessionsTransportRefusal } from './hub-transport.js';

describe('localSessionsTransportRefusal', () => {
  it('allows any HTTPS Hub', () => {
    expect(localSessionsTransportRefusal('https://hub.example.com')).toBeNull();
    expect(localSessionsTransportRefusal('https://203.0.113.9/prefix')).toBeNull();
  });

  it('refuses a plain HTTP Hub on a public host, naming the host', () => {
    const msg = localSessionsTransportRefusal('http://hub.example.com:8080/');
    expect(msg).toContain('hub.example.com:8080');
    expect(msg).toMatch(/HTTPS/);
    expect(msg).not.toMatch(/[–—]/);
    expect(localSessionsTransportRefusal('http://203.0.113.9')).not.toBeNull();
    expect(localSessionsTransportRefusal('http://[2001:db8::1]:3051')).not.toBeNull();
  });

  it('allows plain HTTP to loopback, private and Tailscale hosts', () => {
    for (const url of [
      'http://localhost:3051',
      'http://127.0.0.1:3051',
      'http://127.8.0.1',
      'http://[::1]:3051',
      'http://10.0.0.5',
      'http://172.16.0.1',
      'http://172.31.255.255',
      'http://192.168.1.20:3051',
      'http://100.64.0.1',
      'http://100.127.1.1',
      'http://my-mac.tail1234.ts.net:3051',
      'http://[fd7a:115c:a1e0::1]',
      'http://[fe80::1]',
      'http://[::ffff:192.168.1.2]',
    ]) {
      expect(localSessionsTransportRefusal(url), url).toBeNull();
    }
  });

  it('treats near-miss ranges as public', () => {
    for (const host of [
      '172.32.0.1',
      '172.15.0.1',
      '100.63.0.1',
      '100.128.0.1',
      '192.169.0.1',
      '11.0.0.1',
      'ts.net.example.com',
      'localhost.example.com',
      '::ffff:8.8.8.8',
      'fec0::1',
    ]) {
      expect(isPlainHttpHostTrusted(host), host).toBe(false);
    }
  });
});
