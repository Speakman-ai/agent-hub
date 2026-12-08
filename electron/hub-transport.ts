/**
 * Whether this machine may run a Hub's sessions over the Hub's transport.
 *
 * The runner authenticates with the user's personal key, so over plain HTTP
 * the key crosses the network in clear text (`ws://`). Plain HTTP is accepted
 * only where the traffic stays on this machine, on a private network, or
 * inside a Tailscale tailnet (which encrypts it underneath).
 */
import net from 'node:net';
import { normalizeRemoteBase } from './remote-connection-probe.js';

function ipv4Octets(host: string): number[] | null {
  if (!net.isIPv4(host)) return null;
  return host.split('.').map(Number);
}

function isLocalOrPrivateIpv4(o: number[]): boolean {
  const [a, b] = o;
  if (a === 127 || a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  // Tailscale assigns addresses from the CGNAT range 100.64.0.0/10.
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function isLocalOrPrivateIpv6(host: string): boolean {
  if (!net.isIPv6(host)) return false;
  const h = host.toLowerCase();
  if (h === '::1') return true;
  const mapped = h.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) {
    const o = ipv4Octets(mapped[1]);
    return !!o && isLocalOrPrivateIpv4(o);
  }
  // The URL parser writes a mapped IPv4 address in hex (`::ffff:c0a8:102`).
  const mappedHex = h.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16);
    const lo = parseInt(mappedHex[2], 16);
    return isLocalOrPrivateIpv4([hi >> 8, hi & 0xff, lo >> 8, lo & 0xff]);
  }
  const first = parseInt(h.split(':')[0] || '0', 16);
  // fc00::/7 unique local (Tailscale uses fd7a:115c:a1e0::/48), fe80::/10 link-local.
  if ((first & 0xfe00) === 0xfc00) return true;
  if ((first & 0xffc0) === 0xfe80) return true;
  return false;
}

/** True when plain HTTP to this host keeps traffic local, private or inside a tailnet. */
export function isPlainHttpHostTrusted(hostname: string): boolean {
  const host = hostname
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
    .toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.endsWith('.ts.net')) return true;
  const v4 = ipv4Octets(host);
  if (v4) return isLocalOrPrivateIpv4(v4);
  return isLocalOrPrivateIpv6(host);
}

export function insecureHubTransportMessage(host: string): string {
  return `Local sessions need an HTTPS connection to this Hub. ${host} uses plain HTTP, which would send your key unencrypted. Use the Hub's https:// address, or connect over a private network or Tailscale.`;
}

/**
 * Null when local sessions may run for this Hub URL; otherwise the message
 * that explains why not. An unparseable URL is left to the caller's own check.
 */
export function localSessionsTransportRefusal(hubUrl: string): string | null {
  const base = normalizeRemoteBase(hubUrl);
  if (!base) return null;
  const url = new URL(base);
  if (url.protocol === 'https:') return null;
  if (isPlainHttpHostTrusted(url.hostname)) return null;
  return insecureHubTransportMessage(url.host);
}
