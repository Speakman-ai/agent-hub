import { describe, expect, it } from 'vitest';
import {
  defaultLocalNetworkSettings,
  isAllowedLocalHost,
  devClientOrigins,
  isAllowedLocalOrigin,
  isLoopbackAddress,
  isLoopbackHostHeader,
  isTailscaleAddress,
  parseHostHeader,
  parseLocalNetworkSettings,
  resolveLocalBindHost,
  withPairingQuery,
} from './localNetwork';

const off = { networkAccess: false, localAddresses: ['192.168.1.20'], localHostnames: ['mybox'] };
const on = { ...off, networkAccess: true };

describe('resolveLocalBindHost', () => {
  it('binds loopback in local mode even when AGENT_HUB_HOST asks for 0.0.0.0', () => {
    expect(
      resolveLocalBindHost({ localMode: true, networkAccess: false, configuredHost: '0.0.0.0' }),
    ).toBe('127.0.0.1');
  });

  it('binds all interfaces in local mode when network access is on', () => {
    expect(
      resolveLocalBindHost({ localMode: true, networkAccess: true, configuredHost: '127.0.0.1' }),
    ).toBe('0.0.0.0');
    expect(
      resolveLocalBindHost({ localMode: true, networkAccess: true, configuredHost: undefined }),
    ).toBe('0.0.0.0');
  });

  it('keeps a specific interface the owner configured', () => {
    expect(
      resolveLocalBindHost({ localMode: true, networkAccess: true, configuredHost: '100.70.1.2' }),
    ).toBe('100.70.1.2');
  });

  it('leaves deployments on the configured host', () => {
    expect(
      resolveLocalBindHost({ localMode: false, networkAccess: false, configuredHost: '0.0.0.0' }),
    ).toBe('0.0.0.0');
  });
});

describe('address classification', () => {
  it.each(['127.0.0.1', '127.8.9.1', '::1', '::ffff:127.0.0.1', '[::1]'])('%s is loopback', (a) =>
    expect(isLoopbackAddress(a)).toBe(true),
  );
  it.each(['192.168.1.2', '::ffff:10.0.0.1', '100.64.0.1', '', 'localhost'])(
    '%s is not loopback',
    (a) => expect(isLoopbackAddress(a)).toBe(false),
  );
  it('recognizes the Tailscale range only', () => {
    expect(isTailscaleAddress('100.64.0.1')).toBe(true);
    expect(isTailscaleAddress('100.127.255.254')).toBe(true);
    expect(isTailscaleAddress('::ffff:100.100.1.1')).toBe(true);
    expect(isTailscaleAddress('100.63.0.1')).toBe(false);
    expect(isTailscaleAddress('100.128.0.1')).toBe(false);
  });
});

describe('parseHostHeader', () => {
  it('splits hostname and port, including bracketed IPv6', () => {
    expect(parseHostHeader('localhost:3051')).toEqual({ hostname: 'localhost', port: '3051' });
    expect(parseHostHeader('[::1]:3051')).toEqual({ hostname: '::1', port: '3051' });
    expect(parseHostHeader('Box.Tail1.TS.net')).toEqual({
      hostname: 'box.tail1.ts.net',
      port: null,
    });
    expect(parseHostHeader('')).toBeNull();
    expect(parseHostHeader('evil.com:abc')).toBeNull();
  });
});

describe('isAllowedLocalHost', () => {
  it('allows loopback names on any port with network access off', () => {
    for (const h of ['localhost:3051', '127.0.0.1:9999', '[::1]:3051', 'localhost']) {
      expect(isAllowedLocalHost(h, off)).toBe(true);
    }
  });

  it('refuses rebinding names and LAN names with network access off', () => {
    expect(isAllowedLocalHost('attacker.example:3051', off)).toBe(false);
    expect(isAllowedLocalHost('192.168.1.20:3051', off)).toBe(false);
    expect(isAllowedLocalHost('box.tail1.ts.net:3051', off)).toBe(false);
    expect(isAllowedLocalHost(undefined, off)).toBe(false);
  });

  it('allows own LAN IP, hostname, Tailscale IP and MagicDNS name with network access on', () => {
    expect(isAllowedLocalHost('192.168.1.20:3051', on)).toBe(true);
    expect(isAllowedLocalHost('mybox:3051', on)).toBe(true);
    expect(isAllowedLocalHost('100.101.102.103:3051', on)).toBe(true);
    expect(isAllowedLocalHost('box.tail1.ts.net', on)).toBe(true);
  });

  it('still refuses foreign names with network access on', () => {
    expect(isAllowedLocalHost('attacker.example:3051', on)).toBe(false);
    expect(isAllowedLocalHost('192.168.1.99:3051', on)).toBe(false);
    expect(isAllowedLocalHost('ts.net', on)).toBe(false);
  });
});

describe('isAllowedLocalOrigin', () => {
  const at = (requestHost: string) => ({
    requestHost,
    serverPort: 3051,
    extraOrigins: ['http://localhost:3050'],
  });

  it('allows a missing origin (Electron main, mobile, CLI)', () => {
    expect(isAllowedLocalOrigin(undefined, at('localhost:3051'))).toBe(true);
    expect(isAllowedLocalOrigin('', at('localhost:3051'))).toBe(true);
  });

  it("allows the app's own origin and the dev origin", () => {
    expect(isAllowedLocalOrigin('http://localhost:3051', at('localhost:3051'))).toBe(true);
    expect(isAllowedLocalOrigin('http://localhost:3051', at('127.0.0.1:3051'))).toBe(true);
    expect(isAllowedLocalOrigin('http://localhost:3050', at('localhost:3051'))).toBe(true);
  });

  it('refuses foreign sites and other local web apps', () => {
    expect(isAllowedLocalOrigin('https://evil.example', at('localhost:3051'))).toBe(false);
    expect(isAllowedLocalOrigin('http://localhost:8080', at('localhost:3051'))).toBe(false);
    expect(isAllowedLocalOrigin('null', at('localhost:3051'))).toBe(false);
    expect(isAllowedLocalOrigin('file://', at('localhost:3051'))).toBe(false);
  });

  it('allows a LAN or Tailscale page only when it is the same origin as the request', () => {
    expect(isAllowedLocalOrigin('http://box.tail1.ts.net:3051', at('box.tail1.ts.net:3051'))).toBe(
      true,
    );
    expect(isAllowedLocalOrigin('http://192.168.1.20:3051', at('192.168.1.20:3051'))).toBe(true);
  });

  it('refuses a page served by another Tailscale or LAN machine', () => {
    // Another tailnet machine's page opening a socket to this one, on loopback or by name.
    expect(isAllowedLocalOrigin('http://other.tail1.ts.net:3051', at('localhost:3051'))).toBe(
      false,
    );
    expect(
      isAllowedLocalOrigin('http://other.tail1.ts.net:3051', at('box.tail1.ts.net:3051')),
    ).toBe(false);
    expect(isAllowedLocalOrigin('http://100.70.9.9:3051', at('localhost:3051'))).toBe(false);
    expect(isAllowedLocalOrigin('http://192.168.1.99:3051', at('192.168.1.20:3051'))).toBe(false);
  });
});

describe('isLoopbackHostHeader', () => {
  it('is true only for loopback names', () => {
    expect(isLoopbackHostHeader('localhost:3051')).toBe(true);
    expect(isLoopbackHostHeader('127.0.0.1:3051')).toBe(true);
    expect(isLoopbackHostHeader('192.168.1.20:3050')).toBe(false);
  });
});

describe('settings', () => {
  it('fresh installs start loopback only; existing installs keep network access with a notice', () => {
    expect(defaultLocalNetworkSettings({ existingInstall: false })).toMatchObject({
      networkAccess: false,
      upgradeNoticePending: false,
    });
    expect(defaultLocalNetworkSettings({ existingInstall: true })).toMatchObject({
      networkAccess: true,
      upgradeNoticePending: true,
    });
  });

  it('parses malformed input to the safe default', () => {
    expect(parseLocalNetworkSettings({ networkAccess: 'yes', pairingTokenHash: 'abc' })).toEqual({
      networkAccess: false,
      pairingTokenHash: null,
      pairingTokenCreatedAt: null,
      upgradeNoticePending: false,
    });
  });
});

describe('withPairingQuery', () => {
  it('appends the token with the right separator', () => {
    expect(withPairingQuery('ws://h:1/', 'ahpair_x')).toBe('ws://h:1/?pairing=ahpair_x');
    expect(withPairingQuery('ws://h:1/?token=a', 'ahpair_x')).toBe(
      'ws://h:1/?token=a&pairing=ahpair_x',
    );
    expect(withPairingQuery('ws://h:1/', null)).toBe('ws://h:1/');
  });
});

describe('devClientOrigins', () => {
  it('allows the dev client on its own port, loopback only', () => {
    expect(devClientOrigins('4100', 3151)).toEqual([
      'http://localhost:4100',
      'http://127.0.0.1:4100',
    ]);
    const policy = {
      requestHost: '127.0.0.1:3151',
      serverPort: 3151,
      extraOrigins: devClientOrigins('4100', 3151),
    };
    expect(isAllowedLocalOrigin('http://127.0.0.1:4100', policy)).toBe(true);
    expect(isAllowedLocalOrigin('http://evil.example:4100', policy)).toBe(false);
  });

  it('adds nothing for a missing, invalid or same port', () => {
    expect(devClientOrigins(undefined, 3051)).toEqual([]);
    expect(devClientOrigins('abc', 3051)).toEqual([]);
    expect(devClientOrigins('3051', 3051)).toEqual([]);
  });
});

describe('dev client origins on the network', () => {
  const policy = (requestHost: string) => ({
    requestHost,
    serverPort: 3051,
    extraOrigins: [],
    devClientPorts: [3050],
  });

  it('accepts the Vite page on this machine opening a socket to the API port by the same name', () => {
    expect(isAllowedLocalOrigin('http://192.168.1.20:3050', policy('192.168.1.20:3051'))).toBe(
      true,
    );
    expect(
      isAllowedLocalOrigin('http://box.tail1.ts.net:3050', policy('box.tail1.ts.net:3051')),
    ).toBe(true);
  });

  it('refuses a dev-port page on another host, or another port on this host', () => {
    expect(isAllowedLocalOrigin('http://192.168.1.99:3050', policy('192.168.1.20:3051'))).toBe(
      false,
    );
    expect(isAllowedLocalOrigin('http://192.168.1.20:8080', policy('192.168.1.20:3051'))).toBe(
      false,
    );
  });
});
